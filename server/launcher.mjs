// Launcher logic for the TrueNAS MCP bundle. Node built-ins only.
//
// The bundle host (mcphost, Claude Desktop, ...) passes the user's settings as
// environment variables (see manifest.json). This module checks them, writes
// a config file for the unmodified @truenas/mcp server, and runs its CLI in
// this same process.
//
// Rules:
// - stdout is the MCP channel. Nothing here writes to stdout.
// - The API key is never written to disk. The config names the environment
//   variable that holds it ("apiKeyEnv"), and the server reads it from there.
// - The config always sets "readOnly": true. Changes are disabled for now,
//   because hosts that only forward tools cannot show the server's
//   confirmation prompts (elicitation).

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Environment variables the manifest sets from user_config. */
export const ENV = Object.freeze({
  host: 'TRUENAS_HOST',
  username: 'TRUENAS_USERNAME',
  apiKey: 'TRUENAS_API_KEY',
  tlsFingerprint: 'TRUENAS_TLS_FINGERPRINT',
  allowSelfSigned: 'TRUENAS_ALLOW_SELF_SIGNED',
  systemName: 'TRUENAS_SYSTEM_NAME',
});

export const DEFAULT_SYSTEM_NAME = 'truenas';

/** Exit code for settings that are missing or invalid. */
export const EXIT_BAD_SETTINGS = 78; // EX_CONFIG
/** Exit code for a broken bundle (the upstream package is missing). */
export const EXIT_BROKEN_BUNDLE = 70; // EX_SOFTWARE

const PREFIX = 'truenas-mcp bundle:';

export class SettingsError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(problems.join('\n'));
    this.name = 'SettingsError';
    this.problems = problems;
  }
}

/**
 * A setting's value, or undefined when it is unset. Empty and whitespace-only
 * values count as unset. So does an unfilled "${user_config.x}" placeholder,
 * which some hosts pass through for optional settings the user left empty.
 */
function read(env, name) {
  const value = env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || /^\$\{user_config\.[A-Za-z0-9_]+\}$/.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * The NAS address as the server wants it: a bare host[:port]. Accepts and
 * strips "https://" and a trailing "/", since people paste URLs. Answers the
 * address, or a problem string.
 */
export function normalizeHost(value) {
  let host = value;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(host);
  if (scheme) {
    if (scheme[1].toLowerCase() !== 'https') {
      return {
        problem:
          `NAS address: "${value}" starts with ${scheme[1]}://. The server always connects with ` +
          'HTTPS (wss://). Enter the bare address, for example 192.168.1.10 or nas.lan:8443',
      };
    }
    host = host.slice(scheme[0].length);
  }
  host = host.replace(/\/+$/, '');
  const bad = () => ({
    problem:
      `NAS address: "${value}" is not a host name or IP address with an optional :port, ` +
      'for example 192.168.1.10, nas.lan or nas.lan:8443 (IPv6 in brackets: [fd00::10])',
  });
  if (host === '' || /[\s/?#@\\]/.test(host)) return bad();
  if (!URL.canParse(`https://${host}`)) return bad();
  const url = new URL(`https://${host}`);
  if (url.hostname === '') return bad();
  // URL drops the default port; keep what the user wrote, lower-cased.
  return { host: host.toLowerCase() };
}

/**
 * A SHA-256 fingerprint in the form upstream prints and stores (AB:CD:...).
 * Accepts colon-separated or plain hex in any case, with spaces, and the
 * "sha256 Fingerprint=" prefix openssl prints. Undefined when it is not
 * 32 bytes of hex.
 */
export function normalizeFingerprint(value) {
  const hex = value
    .trim()
    .replace(/^sha-?256\s*fingerprint\s*=\s*/i, '')
    .replace(/[\s:]/g, '')
    .toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) return undefined;
  return hex.replace(/(..)(?!$)/g, '$1:');
}

function parseBoolean(value) {
  if (value === undefined) return { value: false };
  const lower = value.toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return { value: true };
  if (lower === 'false' || lower === '0' || lower === 'no') return { value: false };
  return { problem: `Allow self-signed certificate: "${value}" is not true or false` };
}

/**
 * Reads and checks every setting. Throws a SettingsError listing every
 * problem at once. Never quotes the API key.
 *
 * @returns {{ host: string, username: string, apiKey: string, systemName: string,
 *   tlsFingerprint?: string, allowSelfSigned: boolean, notes: string[] }}
 */
export function readSettings(env = process.env) {
  const problems = [];
  const notes = [];

  let host;
  const rawHost = read(env, ENV.host);
  if (rawHost === undefined) {
    problems.push('NAS address is not set. Enter the NAS IP address or host name, for example 192.168.1.10');
  } else {
    const result = normalizeHost(rawHost);
    if (result.problem) problems.push(result.problem);
    else host = result.host;
  }

  const username = read(env, ENV.username);
  if (username === undefined) {
    problems.push('TrueNAS username is not set. Enter the user the API key belongs to');
  } else if (/[\s\p{Cc}]/u.test(username)) {
    problems.push(`TrueNAS username: "${username}" contains spaces or control characters`);
  }

  const apiKey = read(env, ENV.apiKey);
  if (apiKey === undefined) {
    problems.push('API key is not set. Create one in TrueNAS for the user above and paste it here');
  } else if (/[\s\p{Cc}]/u.test(apiKey)) {
    problems.push('API key contains spaces or line breaks. Paste the key again as one line');
  }

  let tlsFingerprint;
  const rawFingerprint = read(env, ENV.tlsFingerprint);
  if (rawFingerprint !== undefined) {
    tlsFingerprint = normalizeFingerprint(rawFingerprint);
    if (tlsFingerprint === undefined) {
      problems.push(
        'Certificate fingerprint is not a SHA-256 fingerprint: expected 64 hex digits, ' +
          'with or without colons (as openssl prints it)',
      );
    }
  }

  const selfSigned = parseBoolean(read(env, ENV.allowSelfSigned));
  if (selfSigned.problem) problems.push(selfSigned.problem);
  let allowSelfSigned = selfSigned.value === true;
  if (allowSelfSigned && tlsFingerprint !== undefined) {
    // Upstream refuses both at once. The pin is the safer of the two, so it wins.
    allowSelfSigned = false;
    notes.push(
      'Both a certificate fingerprint and "allow self-signed" are set. Using the fingerprint ' +
        'only: the NAS must present exactly that certificate.',
    );
  }

  const systemName = read(env, ENV.systemName) ?? DEFAULT_SYSTEM_NAME;
  if (systemName === 'all') {
    problems.push('System name: "all" is reserved. Choose another name, such as truenas');
  } else if (systemName.length > 64 || /[\p{Cc}]/u.test(systemName)) {
    problems.push('System name must be at most 64 characters, without control characters');
  }

  if (problems.length > 0) throw new SettingsError(problems);
  return {
    host,
    username,
    apiKey,
    systemName,
    ...(tlsFingerprint !== undefined ? { tlsFingerprint } : {}),
    allowSelfSigned,
    notes,
  };
}

/**
 * The config file contents for upstream's strict schema. Holds no secret:
 * the key is read from the environment variable named by apiKeyEnv.
 */
export function buildConfig(settings) {
  const system = {
    name: settings.systemName,
    host: settings.host,
    username: settings.username,
    apiKeyEnv: ENV.apiKey,
    readOnly: true,
  };
  if (settings.tlsFingerprint !== undefined) system.tlsFingerprint = settings.tlsFingerprint;
  else if (settings.allowSelfSigned) system.allowSelfSigned = true;
  return { systems: [system], readOnly: true };
}

/**
 * Creates a private directory (mode 0700) for the config: a fresh one in the
 * temp directory, or in HOME when the temp directory is not writable.
 */
export function makeConfigDir(env = process.env) {
  const bases = [tmpdir(), env.HOME || homedir()].filter(Boolean);
  let lastError;
  for (const base of bases) {
    try {
      return mkdtempSync(join(base, 'truenas-mcp-'));
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `cannot create a directory for the config file in ${bases.join(' or ')}: ${lastError?.message}`,
  );
}

/** Writes config.json with mode 0600 into dir and answers its path. */
export function writeConfig(dir, config) {
  const path = join(dir, 'config.json');
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  if (process.platform !== 'win32') chmodSync(path, 0o600); // the umask can only narrow it
  return path;
}

const here = dirname(fileURLToPath(import.meta.url));

/** The upstream CLI script inside the bundle, from the package's "bin" field. */
export function defaultCliPath(serverDir = here) {
  const pkgDir = join(serverDir, 'node_modules', '@truenas', 'mcp');
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.['truenas-mcp'];
  if (typeof bin !== 'string') throw new Error('@truenas/mcp has no "truenas-mcp" bin entry');
  return join(pkgDir, bin);
}

function fail(code, lines) {
  process.stderr.write(`${PREFIX} ${lines.join('\n')}\n`);
  process.exit(code);
}

/**
 * Checks the settings, writes the config and runs the upstream CLI
 * (`truenas-mcp serve --config <path>`) in this process. From then on the
 * upstream server owns stdio, signals and the exit code. The config directory
 * is removed when the process exits.
 *
 * @param {{ env?: NodeJS.ProcessEnv, cliPath?: string }} [options]
 */
export async function run({ env = process.env, cliPath } = {}) {
  let settings;
  try {
    settings = readSettings(env);
  } catch (error) {
    if (error instanceof SettingsError) {
      fail(EXIT_BAD_SETTINGS, [
        'cannot start, fix these settings:',
        ...error.problems.map((p) => `  - ${p}`),
      ]);
    }
    throw error;
  }
  for (const note of settings.notes) process.stderr.write(`${PREFIX} ${note}\n`);

  let cli = cliPath;
  if (cli === undefined) {
    try {
      cli = defaultCliPath();
    } catch (error) {
      fail(EXIT_BROKEN_BUNDLE, [
        `the bundle is incomplete: cannot find @truenas/mcp in ${join(here, 'node_modules')} ` +
          `(${error.message}). Reinstall the bundle.`,
      ]);
    }
  }
  if (!existsSync(cli)) {
    fail(EXIT_BROKEN_BUNDLE, [`the bundle is incomplete: ${cli} is missing. Reinstall the bundle.`]);
  }

  // The server reads the key from here (apiKeyEnv); store the trimmed value.
  env[ENV.apiKey] = settings.apiKey;
  if (env !== process.env) process.env[ENV.apiKey] = settings.apiKey;

  let dir;
  let configPath;
  try {
    dir = makeConfigDir(env);
    configPath = writeConfig(dir, buildConfig(settings));
  } catch (error) {
    fail(EXIT_BROKEN_BUNDLE, [`cannot write the config file: ${error.message}`]);
  }
  process.on('exit', () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Nothing secret is in it; a leftover is harmless.
    }
  });

  // Upstream's CLI parses process.argv when its module is evaluated.
  process.argv = [process.execPath, cli, 'serve', '--config', configPath];
  await import(pathToFileURL(cli).href);
}

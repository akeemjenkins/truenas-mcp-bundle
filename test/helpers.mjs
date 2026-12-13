// Test helpers. Node built-ins only.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A fake key with a recognizable pattern, so a leak is easy to find. */
export const FAKE_KEY = '1-FAKEKEYfakekey0123456789abcdefFAKEKEYfakekey0123456789abcdef';

export function sandbox(prefix = 'tmb-test-') {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** Every regular file under dir whose bytes contain needle. */
export function filesContaining(dir, needle) {
  const hits = [];
  const walk = (d) => {
    let names;
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(d, name);
      let st;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(path);
      else if (st.isFile() && readFileSync(path).includes(needle)) hits.push(path);
    }
  };
  walk(dir);
  return hits;
}

/** A TCP port on 127.0.0.1 that nothing listens on (connections are refused). */
export async function closedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Resolves mcp_config the way an MCPB host does: ${__dirname} and
 * ${user_config.KEY} (falling back to the option's default, else "").
 */
export function resolveLaunch(manifest, dir, values) {
  const sub = (s) =>
    s.replace(/\$\{([^}]*)\}/g, (_, name) => {
      if (name === '__dirname') return dir;
      const key = name.startsWith('user_config.') ? name.slice('user_config.'.length) : undefined;
      if (key === undefined || !(key in manifest.user_config)) throw new Error(`unknown variable ${name}`);
      const v = values[key];
      if (v !== undefined && v !== '') return String(v);
      const d = manifest.user_config[key].default;
      return d === undefined ? '' : String(d);
    });
  const cfg = manifest.server.mcp_config;
  return {
    command: cfg.command === 'node' ? process.execPath : sub(cfg.command),
    args: cfg.args.map(sub),
    env: Object.fromEntries(Object.entries(cfg.env ?? {}).map(([k, v]) => [k, sub(v)])),
  };
}

/**
 * Spawns a stdio MCP server and speaks newline-delimited JSON-RPC to it.
 * Collects stderr, and every stdout line, so a test can check that stdout
 * carried only JSON-RPC.
 */
export function startStdio(command, args, env) {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const state = { stderr: '', stdoutLines: [], nonJson: [], exit: undefined };
  const pending = new Map();
  let buffer = '';
  let nextId = 1;
  child.stderr.setEncoding('utf8').on('data', (d) => (state.stderr += d));
  child.stdout.setEncoding('utf8').on('data', (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      state.stdoutLines.push(line);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        state.nonJson.push(line);
        continue;
      }
      if (msg.jsonrpc !== '2.0') state.nonJson.push(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const exited = new Promise((resolve) =>
    child.on('exit', (code, signal) => {
      state.exit = { code, signal };
      for (const reject of pending.values()) reject({ error: { message: 'server exited' } });
      resolve(state.exit);
    }),
  );
  const request = (method, params, timeoutMs = 30_000) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out; stderr:\n${state.stderr}`)), timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };
  const notify = (method, params) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
  return { child, state, exited, request, notify };
}

/** Runs a command to completion and answers its exit code, stdout and stderr. */
export function runToEnd(command, args, env, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timed out; stderr:\n${stderr}`));
    }, timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end();
  });
}

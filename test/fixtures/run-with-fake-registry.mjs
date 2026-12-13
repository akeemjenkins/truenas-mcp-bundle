// Runs the launcher as server/launch.mjs does, but with an injected fetch:
//
//   FAKE_FETCH=registry  serve a fake @truenas/mcp (whose CLI is fake-cli.mjs)
//                        from memory, with its lockfile in FAKE_REGISTRY_DIR
//   FAKE_FETCH=offline   fail every request, using the lockfile in
//                        FAKE_REGISTRY_DIR if one is there, else the bundle's
//
// Test-only: the bundle's manifest cannot inject a fetch.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../../server/launcher.mjs';
import { fakeRegistry, offlineFetch } from '../tar-writer.mjs';

const dir = process.env.FAKE_REGISTRY_DIR;
const lockPath = join(dir, 'package-lock.json');
const calls = [];

if (process.env.FAKE_FETCH === 'registry') {
  const reg = fakeRegistry({
    'node_modules/@truenas/mcp': {
      version: '0.1.16',
      files: {
        'package.json': JSON.stringify({ name: '@truenas/mcp', version: '0.1.16', type: 'module', bin: { 'truenas-mcp': 'dist/cli.js' } }),
        'dist/cli.js': { data: readFileSync(new URL('./fake-cli.mjs', import.meta.url), 'utf8'), mode: 0o755 },
      },
    },
    'node_modules/rxjs': { files: { 'package.json': '{"name":"rxjs"}' } },
  });
  writeFileSync(lockPath, JSON.stringify(reg.lock));
  process.on('exit', () => writeFileSync(join(dir, 'calls.json'), JSON.stringify(reg.calls)));
  await run({ fetch: reg.fetch, lockPath });
} else {
  const fetch = (...args) => {
    calls.push(String(args[0]));
    return offlineFetch(...args);
  };
  process.on('exit', () => writeFileSync(join(dir, 'calls.json'), JSON.stringify(calls)));
  await run({ fetch, ...(existsSync(lockPath) ? { lockPath } : {}) });
}

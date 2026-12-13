// Runs an unpacked bundle's launcher with a fetch that always fails, as if
// there were no network: `node run-bundle-offline.mjs <bundle dir>`.
// Test-only: the bundle's manifest cannot inject a fetch.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { offlineFetch } from '../tar-writer.mjs';

const [bundleDir] = process.argv.slice(2);
const { run } = await import(pathToFileURL(join(bundleDir, 'server', 'launcher.mjs')).href);
await run({ fetch: offlineFetch });

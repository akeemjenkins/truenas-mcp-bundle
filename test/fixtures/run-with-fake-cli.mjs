// Runs the launcher exactly as server/launch.mjs does, but with the fake CLI.
import { fileURLToPath } from 'node:url';
import { run } from '../../server/launcher.mjs';

await run({ cliPath: fileURLToPath(new URL('./fake-cli.mjs', import.meta.url)) });

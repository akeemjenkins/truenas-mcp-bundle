// Stands in for @truenas/mcp's dist/cli.js in the launcher tests. When
// imported it records what the launcher handed it (argv, the config file, its
// modes, whether the key is in the environment and whether it is in any file
// under FAKE_CLI_SCAN) into FAKE_CLI_REPORT, then exits with FAKE_CLI_EXIT.
// It never records the key itself, and never writes to stdout.

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const argv = process.argv.slice(2);
const configPath = argv[argv.indexOf('--config') + 1];
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const keyEnv = config.systems[0].apiKeyEnv;
const key = process.env[keyEnv] ?? '';

const filesWithKey = [];
const scan = (dir) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) scan(path);
    else if (st.isFile() && key !== '' && readFileSync(path).includes(key)) filesWithKey.push(path);
  }
};
if (process.env.FAKE_CLI_SCAN) scan(process.env.FAKE_CLI_SCAN);

writeFileSync(
  process.env.FAKE_CLI_REPORT,
  JSON.stringify({
    argv,
    configPath,
    config,
    fileMode: statSync(configPath).mode & 0o777,
    dirMode: statSync(dirname(configPath)).mode & 0o777,
    keyEnv,
    keyLength: key.length,
    keyMatches: key === process.env.FAKE_CLI_EXPECT_KEY,
    filesWithKey,
  }),
);
process.exit(Number(process.env.FAKE_CLI_EXIT ?? 0));

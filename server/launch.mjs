#!/usr/bin/env node
// Entry point of the TrueNAS MCP bundle (manifest.json server.entry_point).
// Checks the settings, writes a key-free config and runs the unmodified
// @truenas/mcp server in this process. See launcher.mjs.
import { run } from './launcher.mjs';

await run();

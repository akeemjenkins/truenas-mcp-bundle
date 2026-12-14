# TrueNAS MCP bundle

This repository packages the official TrueNAS MCP server as an
[MCP bundle](https://github.com/modelcontextprotocol/mcpb) (`.mcpb`).

The server is the npm package [`@truenas/mcp`](https://www.npmjs.com/package/@truenas/mcp),
made by TrueNAS. Its source is at [github.com/truenas/mcp](https://github.com/truenas/mcp).
TrueNAS did not make this bundle.

The bundle contains only a small launcher, about 35 KB. It contains no
TrueNAS code. On first start, the launcher downloads the unmodified
`@truenas/mcp` and its dependencies from registry.npmjs.org, much as
`npx @truenas/mcp` would, and then runs it.

The bundle is built for [mcphost](https://github.com/akeemjenkins/mcphost),
but any MCPB host with Node.js 22 or later can run it, such as Claude Desktop.

The upstream server is in early access. Its authors say not to connect it to
production systems.

## Read-only unless you allow changes

By default the bundle turns off every tool that changes the NAS. You can
read pools, datasets, snapshots, shares, apps, VMs, alerts and health, but
not create, change, start, stop or delete anything.

Turn on **Allow changes** to offer those tools too. The server still asks
you before every change: it shows what it will do (the exact API calls) as
a prompt in your MCP client, through an MCP feature called elicitation, and
makes the change only if you accept. Declining, closing the prompt or not
answering within 5 minutes changes nothing. A client that cannot show the
prompt gets an error instead of a change (the launcher sets
`"requireElicitation": true`).

mcphost passes that prompt through to the client that made the call, from
mcphost 159dfa7 on. Claude Code shows it as a dialog.

The API key's user also needs TrueNAS permission for the change: with a
read-only user (below), change tools answer with a permission error. For
changes, give the user a role that allows them, or a second key for a user
that has one.

## Install in mcphost

mcphost needs a version that runs `node` bundles.

1. Open mcphost and choose to add a server.
2. Search the MCP Registry for **TrueNAS**, and pick
   `io.github.akeemjenkins/truenas-mcp`.
   Or install by URL, with the `.mcpb` link from the
   [latest release](https://github.com/akeemjenkins/truenas-mcp-bundle/releases/latest).
3. Fill in the settings (below) and save.

The server starts when the required settings are filled in.

mcphost then shows **Signed in** next to **Running** once the NAS accepts
the API key, and **Not signed in** when it cannot connect or the key is
rejected; that badge leads to the settings. It reads upstream's
`systems_connection_status`, which the manifest names for mcphost under
`_meta["io.github.akeemjenkins.mcphost"].sign_in_status`. The check is not
counted as a tool call. Other hosts ignore that entry.

## First start

The first start needs internet access to registry.npmjs.org. It downloads
the exact `@truenas/mcp` version the bundle pins, and its dependencies:
about 100 packages, 8 MB. This takes a few seconds. Progress goes to the
server's log.

If the first start has no internet access, the server stops with exit code
69 and says so in the log. Nothing is installed. It tries again on the next
start.

Later starts reuse the install and need no internet.

Each download must:

- come from `https://registry.npmjs.org/`, as named in the bundle's
  `server/package-lock.json`;
- match the lockfile's sha512 hash. Every package is downloaded and checked
  before anything is written to disk.

Each tarball is unpacked with Node.js built-ins only. Only regular files and
folders are accepted. Absolute paths, `..`, links and device files are
refused. Files get mode 0644, or 0755 if they were executable. No package
scripts are run.

### Where files live

| What | Where | In mcphost |
|---|---|---|
| Installed packages | `$HOME/.cache/truenas-mcp/packages/truenas-mcp-<version>-<hash>/node_modules` | `/data/servers/<name>/home/.cache/truenas-mcp/packages/...` |
| Config file (no API key) | `$TMPDIR/truenas-mcp-XXXXXX/config.json`, removed on exit | `/data/servers/<name>/tmp/...` |

`<hash>` is part of the SHA-256 of the lockfile. A new bundle version has a
new lockfile, so it installs into a new folder. The old folder is removed
after the new install succeeds. Other folders in `$HOME/.cache/truenas-mcp/packages` are left
alone.

### Download again

Delete `$HOME/.cache/truenas-mcp/packages` and restart the server. In mcphost that is
`/data/servers/<name>/home/.cache/truenas-mcp/packages`.

Removing the server in mcphost and adding it again also works, but it clears
the server's settings too.

## Settings

| Setting | Required | What to enter |
|---|---|---|
| NAS address | yes | The NAS IP address or host name, as the server reaches it. Example: `192.168.1.10`. Add `:port` only if the web UI is not on port 443. mcphost runs in a container on the NAS, so use the NAS's LAN IP, not `localhost`. |
| TrueNAS username | yes | The user the API key belongs to. Use a dedicated read-only user (below). |
| API key | yes | The API key of that user. It is stored encrypted and passed to the server as an environment variable. It is never written to disk. |
| Certificate fingerprint (SHA-256) | no, but recommended | The SHA-256 fingerprint of the NAS certificate. The server then accepts exactly that certificate. This is the safe way to trust TrueNAS's self-signed certificate. |
| Accept any certificate (less safe) | no | Accepts whatever certificate the NAS presents. Someone on your network could pose as the NAS and capture the API key. Use the fingerprint instead. Ignored when a fingerprint is set. |
| System name | no | The name the assistant uses for this NAS. Default: `truenas`. |
| Allow changes | no | Off (default): read-only. On: tools that change the NAS are offered, and each change asks you first in your MCP client. See [Read-only unless you allow changes](#read-only-unless-you-allow-changes). |

If the certificate is signed by a CA the server trusts, leave both
certificate settings empty.

If a setting is missing or wrong, the server does not start. The reason is in
the server's log (stderr) in mcphost.

## Create a read-only user and API key

Use a dedicated user with the least access that works. Do not use `root` or
`truenas_admin`. Menu names differ a little between TrueNAS releases.

1. In the TrueNAS web UI, go to **Credentials > Users** and click **Add**.
2. Username: for example `mcp-readonly`. It needs no password login, no
   shell and no home directory. Turn on **Disable Password** if your release
   offers it.
3. Give it read-only access to the TrueNAS API:
   - On releases with a **TrueNAS Access** section in the user form, turn it
     on and pick the **Read-Only Admin** role.
   - On other releases, add the user to the auxiliary group
     `truenas_readonly_administrators`.
     (**Credentials > Groups > Privileges** shows which group has which role.)
   This gives the `READONLY_ADMIN` role.
4. Save.
5. Open the user menu (top right) > **API Keys** > **Add**. Pick the user
   from step 2 and give the key a name, such as `mcphost`. Save.
6. Copy the key now. TrueNAS shows it only once.

A few read tools may need more than read-only access, for example to read
app logs or a VM console. They answer with a permission error. That is
expected.

The server always connects over HTTPS (`wss://`). This matters: recent
TrueNAS releases revoke an API key that is used over plain HTTP.

## Get the certificate fingerprint

Run this on any computer that reaches the NAS. Replace `192.168.1.10` with
the NAS address:

```sh
openssl s_client -connect 192.168.1.10:443 </dev/null 2>/dev/null \
  | openssl x509 -noout -fingerprint -sha256
```

It prints a line like this:

```
sha256 Fingerprint=AB:CD:EF:...
```

Paste the whole line, or only the hex part. Colons are optional.

Check the value against the certificate in the TrueNAS web UI
(**Credentials > Certificates**) if you are unsure who answered.

When you renew or replace the certificate, the server refuses to connect and
says the certificate changed. Update the fingerprint setting then.

## When the NAS is unreachable

The server still starts. It answers the MCP handshake and lists its tools.
Each tool call answers that the system is not connected, with the reason,
such as "refused the connection" or "did not answer within 5s". The server
retries the connection at most every 30 seconds, when a tool is called.

So a wrong address shows up in tool results and in the log, not as a crash.

## How the launcher works

`server/launch.mjs` runs first. It:

1. reads the settings from the environment variables the manifest sets;
2. checks them, and exits with a clear message on stderr if one is missing
   or wrong (exit code 78);
3. makes sure `@truenas/mcp` is installed under `$HOME/.cache/truenas-mcp/packages`, and
   downloads it if not (see [First start](#first-start));
4. writes a config file for the upstream server into a new private directory
   in the temp directory (`$TMPDIR/truenas-mcp-XXXXXX/config.json`, mode
   0600). The config names the environment variable that holds the API key
   (`apiKeyEnv`), so the key is not in the file. It sets `readOnly: true`,
   or, with **Allow changes**, `readOnly: false` and `requireElicitation: true`.
5. runs the upstream CLI, `truenas-mcp serve --config <file>`, in the same
   process. From then on the upstream server owns stdin, stdout, signals and
   the exit code.
6. removes the config directory when the process exits.

On Node.js 26 and later, upstream refuses to start when the settings pin a
certificate ("cannot follow this process's global dispatcher
(Dispatcher1Wrapper)"): Node 26 ships undici 8, and upstream's checks expect
undici 7's own default dispatcher. Before starting upstream, the launcher
installs that default, made with upstream's own undici. Upstream's certificate
checks then apply as on Node.js 22 and 24, which the smoke test verifies on
all three.

The launcher never writes to stdout: stdout carries the MCP messages.
It uses only Node.js built-ins.

## Versions

The bundle has its own version, separate from upstream's. Release notes and
the commit that pins it name the `@truenas/mcp` version it installs (the pin is
in `server/package.json`). Bundle 1.0.0 installs `@truenas/mcp@0.1.16`; the
first release, 0.1.16, numbered itself after upstream.

- A new upstream version raises the bundle's minor version (1.0.0 to 1.1.0).
- A fix to the bundle alone, such as a launcher change, raises the patch
  version (1.0.0 to 1.0.1).

A daily workflow checks npm for a newer `@truenas/mcp`. It opens a pull
request that updates `server/package.json`, the lockfile and the
`manifest.json` version, after running all checks. To release, merge it and
push the tag the pull request names:

```sh
git tag v1.1.0 && git push origin v1.1.0
```

The tag builds the bundle, creates a GitHub release with the `.mcpb`, and
publishes it to the MCP Registry.

## Build and test

You need Node.js 22 or later, npm and `zip`.

```sh
npm test           # launcher and fetcher tests (no network)
npm run validate   # check manifest.json with the official mcpb CLI
npm run build      # build dist/truenas-mcp-<version>.mcpb and print its SHA-256
npm run smoke      # unpack the bundle, start it, and talk MCP to it
```

`npm run setup` installs the pinned `@truenas/mcp` into `server/node_modules`
with npm. Only one test uses it: it checks the launcher's config with
upstream's own parser. Without it, that test is skipped. The bundle never
includes `server/node_modules`.

The smoke test needs no NAS. It needs the network, because the first start
downloads from npm. It points the server at a closed port and checks the
handshake, the tool list, that every tool is read-only, and that a tool call
reports the system as not connected. Then it starts the server again with
every download failing, to check that the install is reused.

The build is reproducible: the same inputs give the same SHA-256.

## Licensing

This repository and the bundle's own files are licensed under the Apache
License, Version 2.0, like mcphost. See [LICENSE](LICENSE) and
[NOTICE](NOTICE).

The bundle does not contain or redistribute `@truenas/mcp` or any other npm
package. On first start it downloads the unmodified packages from
registry.npmjs.org, at the versions pinned in `server/package-lock.json`.
Their licenses are their authors':

- `@truenas/mcp` and `@truenas/mcp-base`: AGPL-3.0-only. Source:
  [github.com/truenas/mcp](https://github.com/truenas/mcp).
- `@truenas/api-client`: declares no license. Source:
  [github.com/truenas/api-client-ts](https://github.com/truenas/api-client-ts).
- The other dependencies: the license each declares (MIT, ISC, BSD,
  Apache-2.0 and 0BSD today).

TrueNAS is a trademark of iXsystems, Inc. This project is not affiliated with
or endorsed by TrueNAS or iXsystems.

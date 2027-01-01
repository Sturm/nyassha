# Nyassha

Premium SSH client.

![Nyassha, a premium SSH client](docs/screenshot.jpg)

## Installation

Requires [Node.js](https://nodejs.org/) 22 or newer.

Build the installer for your system:

```bash
npm run dist:mac    # macOS   → release/Nyassha-*.dmg
npm run dist:win    # Windows → release/Nyassha-Setup-*.exe
npm run dist:linux  # Linux   → release/Nyassha-*.AppImage, .deb
```

Open the file from `release/` and install it like any other app.

To run it without installing:

```bash
npm run dev
```

## Agent mode

An AI agent can run commands on your hosts through a local MCP server, without seeing any password or key.

- Every host is off until you switch it on for agents.
- Each command asks you first; no answer within 2 minutes means no. Commands on the host's allowlist run without asking.
  An entry matches the whole command, its input and whether it runs in a terminal. The only placeholder is `{hash}`: exactly 40 hex characters.
- Saved passwords and keys log in by themselves. Hosts with an unknown or changed key, and logins that need something from a
  person (a password that isn't saved, a 2FA code), are refused.
- Agents can read the allowlist of hosts that are on, including the input of each entry, so don't put secrets there.
- Commands that agents send are logged in `agent-log.jsonl` in the data folder, including refused ones. Not logged: listing
  hosts, invalid requests, and commands turned away because 8 are already waiting or running.

Nyassha must be running. To connect Claude Code on macOS:

```bash
claude mcp add --scope user nyassha -e ELECTRON_RUN_AS_NODE=1 -- \
  /Applications/Nyassha.app/Contents/MacOS/Nyassha \
  /Applications/Nyassha.app/Contents/Resources/app.asar/out/main/mcp-bridge.js \
  "$HOME/Library/Application Support/Nyassha/agent/mcp.sock"
```

Installs that still use the harussh data folder have `harussh` instead of `Nyassha` in the last path.
Any program running as your user can use the socket, so the allowlist applies to all of them, not to one agent.
The AppImage and the portable `.exe` can't run the MCP server.

## Updates

Installed apps check [GitHub Releases](https://github.com/Sturm/nyassha/releases) on start and every 6 hours (Settings → Updates).
On Windows (installer) and Linux (AppImage) the update downloads in the background and installs on restart.
On macOS, the portable `.exe` and the `.deb`, the app shows that a new version is out and links to its download page:
macOS only installs updates by itself for code-signed apps.

## Coming from harussh

Nyassha was called harussh before. An existing install keeps its hosts, keys, passwords, snippets and themes:
when Nyassha finds no data of its own, it keeps using the harussh data folder and the same entry in the system keychain.
On macOS the system may ask once whether Nyassha can use the "harussh Safe Storage" keychain item; choose Always Allow.

## Releasing

The version lives in `package.json` and is tagged in git as `vX.Y.Z`:

```bash
npm version patch   # or minor / major: bumps package.json, commits and tags
```

```bash
git push --follow-tags
```

Pushing the tag runs the Release workflow: it builds macOS, Windows and Linux, uploads them to a GitHub release and publishes it.

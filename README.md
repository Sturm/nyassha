# Nyassha

Premium SSH client for macOS, Windows and Linux, with a local MCP server for AI agents.

![Nyassha host list](docs/screenshot.jpg)

## Features

- **Terminal:** tabs, split panes, automatic reconnect, and command history for each host.
- **SFTP:** local and remote files side by side, with drag and drop.
- **Connections:** password, private key or SSH agent login, 2FA prompts, jump hosts and host key verification.
- **Organization:** host groups, icons, reusable command snippets and connection history.
- **Themes:** built-in themes and custom JSON themes.
- **Secrets:** passwords and keys are encrypted through Keychain (macOS), DPAPI (Windows), or libsecret or KWallet (Linux). Without a system secret store, they are kept only until the app quits.
- **Agent access:** AI agents run commands through [MCP](#mcp-server), under your rules.

## Installation

Download a build from [GitHub Releases](https://github.com/Sturm/nyassha/releases/latest), or [build it yourself](#development).

| System  | Formats                                   | Updates                                         |
| ------- | ----------------------------------------- | ----------------------------------------------- |
| macOS   | Unsigned `.dmg` (Apple silicon and Intel) | Manual download                                 |
| Windows | Installer, portable `.exe`                | Installer: automatic. Portable: manual download |
| Linux   | AppImage, `.deb`                          | AppImage: automatic. `.deb`: manual download    |

Nyassha checks for updates on start and every 6 hours, unless you turn that off in **Settings → Updates**. Automatic updates install when you restart or quit the app.

## MCP server

AI agents can list the hosts you open to them (`list_hosts`) and run commands there (`run_command`).

Nyassha must be running. To connect Claude Code on macOS:

```bash
claude mcp add --scope user nyassha -e ELECTRON_RUN_AS_NODE=1 -- \
  /Applications/Nyassha.app/Contents/MacOS/Nyassha \
  /Applications/Nyassha.app/Contents/Resources/app.asar/out/main/mcp-bridge.js \
  "$HOME/Library/Application Support/Nyassha/agent/mcp.sock"
```

The AppImage and the portable `.exe` can't run the MCP server.

### Security

- **Off by default:** agents can use only the hosts you enable.
- **Tied to the target:** access turns off when the address, port, username or login method of the host or any of its jump hosts changes, or when it gets another jump host. Check the host and enable it again.
- **Approval:** every command needs your approval unless it is on the host's allowlist or the host is in auto mode. No answer within 2 minutes means no.
- **Allowlist:** an entry must match the whole command, its input and whether it runs in a terminal. The only placeholder, `{hash}`, matches exactly 40 hex characters.
- **Auto mode:** a switch per host, off by default, that runs every command without asking. You can turn it on only in the Nyassha window, where you must confirm it. Any program running as your user can then run anything on that server, also as root through `sudo`, and delete data irreversibly. It turns off together with agent access.
- **Shared access:** any program running as your user can use the socket, so the allowlist and auto mode apply to all of them, not to one agent.
- **Secrets:** agents never receive your saved passwords or keys, but they can read the allowlists of enabled hosts, including command input. Don't put secrets there.
- **Logins:** unknown or changed host keys are refused, and so are logins that need a password or 2FA code from you.
- **Log:** approved, allowlisted, auto mode and refused commands are written, each with its decision, to `agent-log.jsonl` in the data folder. Host listings, invalid requests and commands over the limit of 8 at once are not logged.

## Development

Requires [Node.js](https://nodejs.org/) 22 or newer.

```bash
npm ci
npm run dev
```

Set `NYASSHA_USER_DATA` to a folder path to use a separate data folder.

| Command                                                      | Purpose                        |
| ------------------------------------------------------------ | ------------------------------ |
| `npm test`                                                   | Run the tests                  |
| `npm run lint`                                               | Run ESLint                     |
| `npm run typecheck`                                          | Check types                    |
| `npm run format:check`                                       | Check formatting               |
| `npm run dist:mac`, `npm run dist:win`, `npm run dist:linux` | Build installers in `release/` |

## Releasing

```bash
npm version patch   # or minor / major
git push --follow-tags
```

`npm version` updates `package.json`, commits and creates a `vX.Y.Z` tag. Pushing the tag builds the app for all three systems and publishes a GitHub release.

## License

MIT

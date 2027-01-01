import { join } from 'node:path'
import type { AgentMcpConfig } from '../../shared/types'

/** How an MCP client starts the bridge: this app's own binary, running as plain Node. */
export function mcpConfig(socketPath: string): AgentMcpConfig | null {
  // Both unpack to a new temporary folder on every start, so there is no lasting path to give.
  if (process.env.APPIMAGE || process.env.PORTABLE_EXECUTABLE_FILE) return null
  return {
    command: process.execPath,
    args: [join(__dirname, 'mcp-bridge.js'), socketPath],
    env: { ELECTRON_RUN_AS_NODE: '1' }
  }
}

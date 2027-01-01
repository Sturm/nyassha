// MCP server over stdio that an AI client starts:
//   ELECTRON_RUN_AS_NODE=1 Nyassha mcp-bridge.js <socket>
// It only translates MCP to the app's local socket; the app enforces all rules.
// A separate bundle that runs as plain Node: import nothing but node: modules.
import { connect, type Socket } from 'node:net'
import { createInterface } from 'node:readline'

type Id = string | number
interface Message {
  id?: Id
  method?: string
  params?: Record<string, unknown>
}

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2024-11-05']

// Limits here only inform the agent; schemas.ts has the ones that count.
const TOOLS = [
  {
    name: 'list_hosts',
    description:
      'List the SSH hosts that the user opened to agents in Nyassha. On a host with auto: true every command runs ' +
      'without asking the user; on the others only the commands in runsWithoutAsking do.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'run_command',
    description:
      'Run one command on a host over SSH and return stdout, stderr and the exit code. ' +
      'On a host with auto: true it runs at once and nobody checks it first, so be careful with anything that ' +
      'changes or deletes data. On other hosts, unless command, pty and stdin all match an entry in ' +
      'runsWithoutAsking, the user is asked first, and no answer within 2 minutes means no. ' +
      'Only the last 64 KB of each output stream is returned.',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Host id from list_hosts' },
        command: { type: 'string', description: 'The whole command line, run by the login shell of the remote user' },
        pty: {
          type: 'boolean',
          description: 'Run in a terminal, for commands that need a TTY. stderr is then part of stdout. Default: false'
        },
        stdin: { type: 'string', description: 'Text for the command\'s input, e.g. "y\\n" to confirm a question' },
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600, description: 'Default: 120' }
      },
      required: ['host', 'command'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
  }
]

const socketPath = process.argv[2]
if (!socketPath) {
  console.error('Usage: mcp-bridge.js <socket path>. Copy the MCP configuration from Nyassha.')
  process.exit(1)
}

const running = new Map<Id, Socket>()

function send(message: object): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
}

/** One request to the app, on its own connection. Resolves with null when canceled. */
function callApp(id: Id, request: object): Promise<{ result?: unknown; error?: string } | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let error = 'Nyassha closed the connection.'
    const socket = connect(socketPath!, () => socket.write(JSON.stringify(request) + '\n'))
    running.set(id, socket)
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.on('error', (err: NodeJS.ErrnoException) => {
      error =
        err.code === 'ENOENT' || err.code === 'ECONNREFUSED'
          ? 'Nyassha is not running. Ask the user to open it, then try again.'
          : `Could not reach Nyassha: ${err.message}`
    })
    socket.on('close', () => {
      if (!running.delete(id)) return resolve(null)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { result?: unknown; error?: string })
      } catch {
        resolve({ error })
      }
    })
  })
}

async function callTool(id: Id, params: Record<string, unknown>): Promise<void> {
  const name = params.name
  if (name !== 'list_hosts' && name !== 'run_command') {
    return send({ id, error: { code: -32602, message: `Unknown tool: ${String(name)}` } })
  }
  const reply = await callApp(
    id,
    name === 'run_command' ? { method: name, params: params.arguments ?? {} } : { method: name }
  )
  if (!reply) return
  const text = reply.error ?? JSON.stringify(reply.result, null, 2)
  send({ id, result: { content: [{ type: 'text', text }], isError: reply.error !== undefined } })
}

function onMessage({ id, method, params = {} }: Message): void {
  if (method === 'notifications/cancelled') {
    const target = params.requestId as Id
    const socket = running.get(target)
    running.delete(target)
    socket?.destroy()
    return
  }
  if (id === undefined || method === undefined) return // other notifications and replies
  if (method === 'initialize') {
    const asked = params.protocolVersion as string
    send({
      id,
      result: {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'nyassha', version: '1.0.0' }
      }
    })
  } else if (method === 'ping') send({ id, result: {} })
  else if (method === 'tools/list') send({ id, result: { tools: TOOLS } })
  else if (method === 'tools/call') void callTool(id, params)
  else send({ id, error: { code: -32601, message: `Unknown method: ${method}` } })
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  if (!line.trim()) return
  try {
    onMessage(JSON.parse(line) as Message)
  } catch {
    send({ id: null, error: { code: -32700, message: 'Invalid JSON' } })
  }
})
// The client is gone: exiting closes the sockets, which cancels what is running.
lines.on('close', () => process.exit(0))

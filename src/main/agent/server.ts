// Local socket for the MCP bridge: a Unix socket only this user can open, or a named
// pipe on Windows. One JSON line in, one JSON line out; closing early cancels the request.
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { agentRequest } from '../schemas'
import type { AgentService } from './service'

const MAX_REQUEST_BYTES = 1024 * 1024
const REQUEST_TIMEOUT_MS = 5000

export function agentSocketPath(userData: string): string {
  if (process.platform === 'win32') {
    return '\\\\.\\pipe\\nyassha-agent-' + createHash('sha256').update(userData).digest('hex').slice(0, 16)
  }
  return join(userData, 'agent', 'mcp.sock')
}

export class AgentServer {
  private server: Server | null = null
  private sockets = new Set<Socket>()
  listening = false
  error: string | undefined

  constructor(
    readonly path: string,
    private service: AgentService
  ) {}

  /** Never rejects: the app works without agent mode, `error` says what is wrong. */
  async start(): Promise<void> {
    try {
      await this.listen()
      this.listening = true
    } catch (err) {
      this.close()
      this.error = err instanceof Error ? err.message : String(err)
      console.error('Agent socket:', err)
    }
  }

  close(): void {
    this.listening = false
    this.server?.close()
    for (const s of this.sockets) s.destroy()
  }

  private async listen(): Promise<void> {
    const unix = process.platform !== 'win32'
    if (unix) {
      // The system limit; longer paths would be cut silently.
      if (Buffer.byteLength(this.path) > 103) throw new Error('The data folder path is too long for a socket.')
      // The private folder protects the socket before its own mode is set.
      const dir = join(this.path, '..')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      chmodSync(dir, 0o700)
      // Left by a crash. The app is single-instance per data folder, so nobody uses it.
      if (lstatSync(this.path, { throwIfNoEntry: false })?.isSocket()) rmSync(this.path)
    }
    const server = createServer((socket) => this.accept(socket))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.path, resolve)
    })
    server.on('error', (err) => console.error('Agent socket:', err))
    if (unix) chmodSync(this.path, 0o600)
  }

  private accept(socket: Socket): void {
    const abort = new AbortController()
    const chunks: Buffer[] = []
    let size = 0
    this.sockets.add(socket)
    const timer = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS)
    socket.on('error', () => {}) // 'close' follows
    socket.on('close', () => {
      clearTimeout(timer)
      this.sockets.delete(socket)
      abort.abort()
    })
    const onData = (chunk: Buffer): void => {
      size += chunk.length
      if (size > MAX_REQUEST_BYTES) return void socket.destroy()
      chunks.push(chunk)
      if (!chunk.includes(10)) return
      clearTimeout(timer)
      socket.off('data', onData)
      socket.resume() // keep reading, to notice when the other side leaves
      const text = Buffer.concat(chunks).toString('utf8')
      void this.reply(text.slice(0, text.indexOf('\n')), abort.signal).then((reply) => {
        if (!socket.destroyed) socket.end(JSON.stringify(reply) + '\n')
      })
    }
    socket.on('data', onData)
  }

  private async reply(line: string, signal: AbortSignal): Promise<{ result: unknown } | { error: string }> {
    try {
      const request = agentRequest.safeParse(JSON.parse(line))
      if (!request.success) return { error: `Invalid request: ${z.prettifyError(request.error)}` }
      return { result: await this.service.handle(request.data, signal) }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }
}

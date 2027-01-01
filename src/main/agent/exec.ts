import type { ClientChannel } from 'ssh2'
import type { AgentCommand } from '../../shared/types'
import { dial, hostLabel, type Failure } from '../connection'
import type { Prompter } from '../prompts'
import type { Store, StoredHost } from '../store'

export const MAX_OUTPUT_BYTES = 64 * 1024

export interface ExecResult {
  stdout: string
  stderr: string
  // null = killed by `signal`, timed out, or the connection was lost
  exitCode: number | null
  signal?: string | undefined
  timedOut: boolean
  // true = only the end of stdout/stderr was kept
  truncated: boolean
  error?: string | undefined
}

/** The command never started. `message` is for the agent, `detail` for the user's log. */
export class ConnectError extends Error {
  constructor(
    message: string,
    readonly detail: string
  ) {
    super(message)
  }
}

type PersonNeeded = 'hostkey' | 'auth' | null

function personNeeded(needed: NonNullable<PersonNeeded>, who: string): string {
  return needed === 'hostkey'
    ? `The host key of ${who} is not trusted yet. The user must connect to it once in Nyassha and check the key.`
    : `Logging in to ${who} needs a password or a 2FA code from a person, so agents can't use it.`
}

/** Agents may not have access to the jump host, so its name, address and SSH errors stay in the log. */
function connectError(host: StoredHost, failure: Failure | null, needed: PersonNeeded, askedBy: string): ConnectError {
  const detail = needed ? personNeeded(needed, askedBy) : (failure?.message ?? 'Could not connect.')
  if (!failure?.viaJump) return new ConnectError(detail, detail)
  const jump = `a jump host of ${hostLabel(host)}`
  if (needed) return new ConnectError(personNeeded(needed, jump), detail)
  if (failure.code === 'hostkey') return new ConnectError(`The host key of ${jump} has changed.`, detail)
  return new ConnectError(
    `Could not connect to ${hostLabel(host)} through its jump host. The user can see the reason in the agent log.`,
    detail
  )
}

/** Keeps the last MAX_OUTPUT_BYTES of a stream: errors are usually at the end. */
class Tail {
  private buf = Buffer.alloc(0)
  truncated = false

  push(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk])
    if (this.buf.length <= MAX_OUTPUT_BYTES) return
    this.buf = this.buf.subarray(-MAX_OUTPUT_BYTES)
    this.truncated = true
  }

  toString(): string {
    return this.buf.toString('utf8')
  }
}

/**
 * Runs one command over its own connection. Nobody answers prompts here: an unknown
 * host key or a login that needs a person fails, also on jump hosts. Rejects when the
 * command never started; once it has, every outcome is a result.
 */
export function execOnHost(
  store: Store,
  host: StoredHost,
  cmd: AgentCommand,
  timeoutMs: number,
  signal: AbortSignal
): Promise<ExecResult> {
  let needed: PersonNeeded = null
  let askedBy = ''
  const prompter: Pick<Prompter, 'ask'> = {
    ask: (question) => {
      needed = question.kind
      askedBy = question.host
      return { answer: Promise.resolve(null), cancel: () => {} }
    }
  }

  return new Promise((resolve, reject) => {
    const { client, failure } = dial({ store, prompter, tabId: 'agent' }, host)
    const stdout = new Tail()
    const stderr = new Tail()
    let stream: ClientChannel | null = null
    let exit: { code: number | null; signal?: string | undefined } | null = null
    let timer: NodeJS.Timeout | undefined
    let settled = false

    const settle = (timedOut: boolean, error?: string | ConnectError): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      client.end()
      if (error instanceof ConnectError) return reject(error)
      if (!stream) return reject(new Error(error))
      resolve({
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        exitCode: exit?.code ?? null,
        signal: exit?.signal,
        timedOut,
        truncated: stdout.truncated || stderr.truncated,
        error
      })
    }
    // Asks the server to stop the command; not every server supports it.
    const stop = (): void => {
      stream?.signal('TERM')
      stream?.close()
    }
    const onAbort = (): void => {
      stop()
      settle(false, stream ? 'Canceled. The command may still be running on the server.' : 'Canceled.')
    }
    signal.addEventListener('abort', onAbort)
    if (signal.aborted) return onAbort()

    client.on('ready', () => {
      if (settled) return
      client.exec(cmd.command, cmd.pty ? { pty: { term: 'xterm', cols: 200, rows: 50 } } : {}, (err, channel) => {
        if (settled) return
        if (err) {
          return settle(false, `${hostLabel(host)} refused to run the command: ${err.message}`)
        }
        stream = channel
        timer = setTimeout(() => {
          stop()
          settle(true, `Stopped waiting after ${timeoutMs / 1000}s. The command may still be running on the server.`)
        }, timeoutMs)
        channel.on('data', (d: Buffer) => stdout.push(d))
        channel.stderr.on('data', (d: Buffer) => stderr.push(d))
        channel.on('exit', (code: number | null, sig?: string) => {
          exit = { code, signal: sig }
        })
        channel.on('close', () => settle(false, exit ? undefined : 'The connection closed before the command ended.'))
        // A terminal stays open like a real one; otherwise the command sees the end of its input.
        if (!cmd.pty) channel.end(cmd.stdin)
        else if (cmd.stdin) channel.write(cmd.stdin)
      })
    })
    client.on('close', () => {
      if (stream) settle(false, 'The connection closed before the command ended.')
      else settle(false, connectError(host, failure(), needed, askedBy))
    })
  })
}

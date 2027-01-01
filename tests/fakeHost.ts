// An SSH server on localhost that stands in for a real host. It runs nothing: every
// command has a canned reply.
import { generateKeyPairSync } from 'node:crypto'
import { connect, type AddressInfo } from 'node:net'
import ssh2, { type ServerChannel } from 'ssh2'
import { fingerprint } from '../src/main/connection'

const { Server, utils } = ssh2

export const PASSWORD = 'fake-password-for-tests'
export const HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f9001234567'

export interface FakeHost {
  port: number
  fingerprint: string
  commands: string[]
  close(): void
}

export async function startFakeHost(login: 'password' | '2fa' = 'password'): Promise<FakeHost> {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const pem = privateKey.export({ type: 'sec1', format: 'pem' }).toString()
  const parsed = utils.parseKey(pem)
  if (parsed instanceof Error) throw parsed
  const commands: string[] = []

  const server = new Server({ hostKeys: [pem] }, (client) => {
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      if (login === '2fa' && ctx.method === 'keyboard-interactive') {
        ctx.prompt([{ prompt: 'One-time code: ', echo: false }], () => ctx.reject())
      } else if (login === 'password' && ctx.method === 'password' && ctx.password === PASSWORD) ctx.accept()
      else ctx.reject([login === '2fa' ? 'keyboard-interactive' : 'password'])
    })
    // Works as a jump host too.
    client.on('tcpip', (accept, reject, { destIP, destPort }) => {
      const socket = connect(destPort, destIP)
      socket.on('error', () => reject())
      socket.on('connect', () => {
        const channel = accept()
        channel.on('error', () => {})
        channel.pipe(socket).pipe(channel)
      })
    })
    client.on('ready', () =>
      client.on('session', (accept) => {
        const session = accept()
        let pty = false
        session.on('pty', (acceptPty) => {
          pty = true
          acceptPty?.()
        })
        session.on('exec', (acceptExec, _reject, { command }) => {
          commands.push(command)
          run(command, pty, acceptExec())
        })
      })
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    fingerprint: fingerprint(parsed.getPublicSSH()),
    commands,
    close: () => server.close()
  }
}

function run(command: string, pty: boolean, ch: ServerChannel): void {
  const exit = (code: number): void => {
    ch.exit(code)
    ch.end()
  }
  if (command.startsWith('deploy')) {
    if (!pty) {
      ch.stderr.write('needs a terminal\n')
      return exit(2)
    }
    ch.write('Deploy? [y/N] ')
    ch.on('data', (d: Buffer) => {
      const yes = d.toString() === 'y\n'
      ch.write(yes ? 'deployed\n' : 'aborted\n')
      exit(yes ? 0 : 1)
    })
  } else if (command === 'cat') {
    ch.on('data', (d: Buffer) => ch.write(d))
    ch.on('end', () => exit(0))
  } else if (command === 'big') {
    ch.write('x'.repeat(200_000) + 'THE END')
    exit(0)
  } else if (command !== 'hang') {
    ch.write('out\n')
    ch.stderr.write('err\n')
    exit(3)
  }
}

// Agent mode from end to end: the real bridge process, socket, rules and SSH client
// against a fake host on localhost.
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { AgentApproval, AgentCommand, HostInput } from '../src/shared/types'
import type { ExecResult } from '../src/main/agent/exec'
import { AgentLog } from '../src/main/agent/log'
import { matchesCommand } from '../src/main/agent/rules'
import { AgentServer, agentSocketPath } from '../src/main/agent/server'
import { AgentService } from '../src/main/agent/service'
import { LEGACY_DATA_FILE } from '../src/main/legacy'
import { agentAccess, agentRequest } from '../src/main/schemas'
import { Store } from '../src/main/store'
import { HASH, PASSWORD, startFakeHost, type FakeHost } from './fakeHost'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s).map((b) => b ^ 0x5a),
    decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString()
  }
}))

const DEPLOY: AgentCommand = { command: 'deploy {hash}', pty: true, stdin: 'y\n' }

interface ToolResult {
  isError: boolean
  content: [{ text: string }]
}

class McpClient {
  private nextId = 1
  private waiting = new Map<number, (message: { result?: unknown; error?: unknown }) => void>()
  readonly process: ChildProcess

  constructor(socket: string) {
    this.process = spawn(process.execPath, ['src/main/agent/bridge.ts', socket], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, NODE_NO_WARNINGS: '1' }
    })
    createInterface({ input: this.process.stdout! }).on('line', (line) => {
      const message = JSON.parse(line) as { id: number; result?: unknown; error?: unknown }
      this.waiting.get(message.id)?.(message)
    })
  }

  notify(method: string, params: object): void {
    this.process.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  request(method: string, params: object = {}): Promise<{ result?: unknown; error?: unknown }> {
    const id = this.nextId++
    this.process.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    return new Promise((resolve) => this.waiting.set(id, resolve))
  }

  async call(name: string, args: object = {}): Promise<ToolResult> {
    return (await this.request('tools/call', { name, arguments: args })).result as ToolResult
  }

  async run(args: object): Promise<ExecResult> {
    const result = await this.call('run_command', args)
    expect(result.content[0].text).toMatch(/^\{/)
    return JSON.parse(result.content[0].text) as ExecResult
  }

  async fail(args: object): Promise<string> {
    const result = await this.call('run_command', args)
    expect(result.isError).toBe(true)
    return result.content[0].text
  }
}

let dir: string
let host: FakeHost
let store: Store
let service: AgentService
let server: AgentServer
let mcp: McpClient
let approvals: AgentApproval[]
let closedApprovals: string[]
// What the "user" does with a question.
let onApproval: (approval: AgentApproval) => void

function addHost(port: number, label = 'prod', password: string | null = PASSWORD): string {
  const input: HostInput = {
    label,
    group: '',
    hostname: '127.0.0.1',
    port,
    username: 'ubuntu',
    auth: 'password',
    color: '',
    icon: '',
    autoReconnect: false,
    jumpHostId: '',
    password
  }
  return store.saveHost(input).id
}

/** A saved host with a trusted key, open to agents. */
function openHost(allow: AgentCommand[] = []): string {
  const id = addHost(host.port)
  store.setKnownHost(`127.0.0.1:${host.port}`, host.fingerprint)
  store.setAgentAccess(id, { enabled: true, auto: false, allow })
  return id
}

const log = (): ReturnType<AgentLog['list']> => new AgentLog(dir).list()

async function start(approvalMs: number): Promise<void> {
  const agentLog = new AgentLog(dir)
  service = new AgentService(
    store,
    agentLog,
    {
      approval: (a) => {
        approvals.push(a)
        onApproval(a)
      },
      approvalClosed: (id) => closedApprovals.push(id),
      log: () => {}
    },
    approvalMs
  )
  server = new AgentServer(agentSocketPath(dir), service)
  await server.start()
  expect(server.error).toBeUndefined()
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'nya-'))
  host = await startFakeHost()
  store = new Store(dir)
  approvals = []
  closedApprovals = []
  onApproval = () => {}
  await start(400)
  mcp = new McpClient(server.path)
})

afterEach(() => {
  mcp.process.kill()
  server.close()
  host.close()
  rmSync(dir, { recursive: true })
})

test('the allowlist matches whole commands only, with {hash} as 40 hex characters', () => {
  expect(matchesCommand('deploy {hash}', `deploy ${HASH}`)).toBe(true)
  for (const command of [
    'deploy',
    `deploy ${HASH}0`,
    `deploy ${HASH.slice(1)}`,
    `deploy ${HASH.slice(1)}g`,
    `deploy ${HASH}\n`,
    `deploy ${HASH}; id`,
    ` deploy ${HASH}`,
    `x\ndeploy ${HASH}`,
    'deploy {hash}'
  ]) {
    expect(matchesCommand('deploy {hash}', command), command).toBe(false)
  }
  expect(matchesCommand('ls *', 'ls /etc')).toBe(false)
  expect(matchesCommand('ls .', 'ls x')).toBe(false)
  expect(matchesCommand('a|b $(c) [d] \\e', 'a|b $(c) [d] \\e')).toBe(true)
})

test('commands with hidden characters are refused', async () => {
  const id = openHost()
  for (const command of ['ls\u0000', 'ls \u202e/', 'ls\u200b', '\u001b[2Kls', 'ls\rid', '  ']) {
    expect(await mcp.fail({ host: id, command })).toContain('Invalid request')
    expect(
      agentAccess.safeParse({ enabled: true, auto: false, allow: [{ command, pty: false, stdin: '' }] }).success
    ).toBe(false)
  }
  expect(approvals).toEqual([])
})

test('MCP handshake, tool list and unknown methods', async () => {
  const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
  expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'nyassha' } })
  const { tools } = (await mcp.request('tools/list')).result as { tools: { name: string }[] }
  expect(tools.map((t) => t.name)).toEqual(['list_hosts', 'run_command'])
  expect((await mcp.request('settings/set')).error).toMatchObject({ code: -32601 })
  expect((await mcp.request('tools/call', { name: 'set_access' })).error).toMatchObject({ code: -32602 })
})

test.skipIf(process.platform === 'win32')('only this user can open the socket', () => {
  expect(statSync(server.path).mode & 0o777).toBe(0o600)
  expect(statSync(join(server.path, '..')).mode & 0o777).toBe(0o700)
})

test('hosts are off by default and only open ones are listed, without secrets', async () => {
  const off = addHost(host.port, 'secret-host')
  const on = openHost([DEPLOY])
  const { text } = (await mcp.call('list_hosts')).content[0]
  const { hosts } = JSON.parse(text) as { hosts: object[] }
  expect(hosts).toEqual([
    {
      id: on,
      name: 'prod',
      username: 'ubuntu',
      hostname: '127.0.0.1',
      port: host.port,
      auto: false,
      runsWithoutAsking: [DEPLOY]
    }
  ])
  expect(text).not.toContain(PASSWORD)

  // Same answer for a host that is off and one that doesn't exist.
  const refused = await mcp.fail({ host: off, command: 'id' })
  expect(refused).toContain('no access')
  expect(await mcp.fail({ host: 'nope', command: 'id' })).toBe(refused)
  expect(host.commands).toEqual([])
  expect(approvals).toEqual([])
  expect(log().map((e) => e.decision)).toEqual(['blocked', 'blocked'])
})

test('an allowlisted deploy answers its question in a terminal, without asking the user', async () => {
  const id = openHost([DEPLOY])
  const result = await mcp.run({ host: id, command: `deploy ${HASH}`, pty: true, stdin: 'y\n' })
  expect(result).toMatchObject({ exitCode: 0, timedOut: false, truncated: false })
  expect(result.stdout).toContain('deployed')
  expect(approvals).toEqual([])
  expect(log()).toMatchObject([
    { host: 'prod', command: `deploy ${HASH}`, pty: true, stdin: true, decision: 'allowed', exitCode: 0 }
  ])
})

test('in auto mode every command runs without asking, and is logged as such', async () => {
  const id = openHost()
  store.setAgentAccess(id, { enabled: true, auto: true, allow: [DEPLOY] })
  const { text } = (await mcp.call('list_hosts')).content[0]
  expect(JSON.parse(text)).toMatchObject({ hosts: [{ id, auto: true, runsWithoutAsking: [DEPLOY] }] })

  expect(await mcp.run({ host: id, command: 'anything' })).toMatchObject({ stdout: 'out\n', exitCode: 3 })
  await mcp.run({ host: id, command: `deploy ${HASH}`, pty: true, stdin: 'y\n' })
  expect(approvals).toEqual([])
  expect(log().map((e) => [e.command, e.decision, e.exitCode])).toEqual([
    [`deploy ${HASH}`, 'allowed', 0],
    ['anything', 'auto', 3]
  ])

  // It covers this host only, and only until it's switched off.
  const other = addHost(host.port, 'other')
  store.setAgentAccess(other, { enabled: true, auto: false, allow: [] })
  expect(await mcp.fail({ host: other, command: 'id' })).toContain('did not answer')
  store.setAgentAccess(id, { enabled: true, auto: false, allow: [] })
  expect(await mcp.fail({ host: id, command: 'id' })).toContain('did not answer')
  store.setAgentAccess(id, { enabled: false, auto: true, allow: [] })
  expect(await mcp.fail({ host: id, command: 'id' })).toContain('no access')
  expect(host.commands).toHaveLength(2)
})

test('auto mode does not skip the host key or login checks', async () => {
  const auto = { enabled: true, auto: true, allow: [] }
  const id = openHost()
  store.setAgentAccess(id, auto)
  store.setKnownHost(`127.0.0.1:${host.port}`, 'SHA256:other')
  expect(await mcp.fail({ host: id, command: 'id' })).toContain('has changed')

  const fresh = await startFakeHost('2fa')
  const freshId = addHost(fresh.port, 'fresh', null)
  store.setAgentAccess(freshId, auto)
  expect(await mcp.fail({ host: freshId, command: 'id' })).toContain('not trusted yet')
  store.setKnownHost(`127.0.0.1:${fresh.port}`, fresh.fingerprint)
  expect(await mcp.fail({ host: freshId, command: 'id' })).toContain('2FA code from a person')
  expect([...host.commands, ...fresh.commands]).toEqual([])
  expect(log().map((e) => e.decision)).toEqual(['auto', 'auto', 'auto'])
  fresh.close()
})

test('the socket can’t switch auto mode on', async () => {
  const id = openHost()
  const access = { enabled: true, auto: true, allow: [] }
  for (const method of ['set_access', 'agent:setAccess', 'setAgentAccess']) {
    expect(agentRequest.safeParse({ method, params: { host: id, ...access } }).success).toBe(false)
  }
  expect(await mcp.fail({ host: id, command: 'id', auto: true })).toContain('Invalid request')
  expect(store.getAgentAccess()[id]!.auto).toBe(false)
})

test('a different pty or stdin is not covered by the allowlist', async () => {
  const id = openHost([DEPLOY])
  onApproval = (a) => service.answer(a.id, false)
  const command = `deploy ${HASH}`
  for (const args of [{}, { pty: true }, { stdin: 'y\n' }, { pty: true, stdin: 'y' }]) {
    expect(await mcp.fail({ host: id, command, ...args })).toContain('denied')
  }
  expect(approvals).toHaveLength(4)
  expect(approvals[1]).toMatchObject({
    command,
    pty: true,
    stdin: '',
    host: 'prod',
    target: `ubuntu@127.0.0.1:${host.port}`
  })
  expect(host.commands).toEqual([])
})

test('an approved command returns stdout, stderr and its exit code', async () => {
  const id = openHost()
  onApproval = (a) => service.answer(a.id, true)
  expect(await mcp.run({ host: id, command: 'anything' })).toMatchObject({
    stdout: 'out\n',
    stderr: 'err\n',
    exitCode: 3
  })
  expect(await mcp.run({ host: id, command: 'cat', stdin: 'hello' })).toMatchObject({ stdout: 'hello', exitCode: 0 })
  expect(log().map((e) => [e.decision, e.exitCode])).toEqual([
    ['approved', 0],
    ['approved', 3]
  ])
})

test('no answer means no, and a late answer changes nothing', async () => {
  const id = openHost()
  expect(await mcp.fail({ host: id, command: 'id' })).toContain('did not answer')
  service.answer(approvals[0]!.id, true)
  expect(closedApprovals).toEqual([approvals[0]!.id])
  expect(service.approvals()).toEqual([])
  expect(host.commands).toEqual([])
  expect(log()[0]).toMatchObject({ decision: 'timeout', exitCode: null })
})

test('switching the host off while the question is open refuses the command', async () => {
  const id = openHost()
  onApproval = (a) => {
    store.setAgentAccess(id, { enabled: false, auto: false, allow: [] })
    service.answer(a.id, true)
  }
  expect(await mcp.fail({ host: id, command: 'id' })).toContain('no access')
  expect(host.commands).toEqual([])
})

describe('while the question is open', () => {
  let id: string
  let jumpId: string
  const edit = (hostId: string, patch: Partial<HostInput>): void => {
    const { createdAt: _createdAt, lastConnectedAt: _last, ...fields } = store.getHost(hostId)!
    store.saveHost({ ...fields, icon: '', jumpHostId: fields.jumpHostId ?? '', ...patch })
  }
  const runAfter = (change: () => void): void => {
    onApproval = (a) => {
      change()
      service.answer(a.id, true)
    }
  }

  beforeEach(() => {
    id = openHost()
    jumpId = addHost(host.port, 'bastion')
  })

  test.each([
    ['the host', () => edit(id, { username: 'root' })],
    ['its jump host', () => edit(jumpId, { username: 'root' })]
  ])('a new target for %s refuses the command, even if opened again', async (_name, change) => {
    edit(id, { jumpHostId: jumpId })
    store.setAgentAccess(id, { enabled: true, auto: false, allow: [] })
    runAfter(change)
    expect(await mcp.fail({ host: id, command: 'id' })).toContain('no access')
    expect(JSON.parse((await mcp.call('list_hosts')).content[0].text)).toEqual({ hosts: [] })

    store.setAgentAccess(id, { enabled: true, auto: false, allow: [] })
    runAfter(() => {
      edit(jumpId, { hostname: 'localhost' })
      store.setAgentAccess(id, { enabled: true, auto: false, allow: [] })
    })
    expect(await mcp.fail({ host: id, command: 'id' })).toContain('no access')
    expect(host.commands).toEqual([])
  })

  test('connecting to the host or renaming it does not matter', async () => {
    runAfter(() => {
      store.touchHost(id)
      edit(id, { label: 'renamed' })
    })
    expect(await mcp.run({ host: id, command: 'id' })).toMatchObject({ stdout: 'out\n' })
  })
})

test('a canceled request closes its question', async () => {
  const id = openHost()
  const asked = new Promise<void>((resolve) => (onApproval = () => resolve()))
  void mcp.call('run_command', { host: id, command: 'id' })
  await asked
  mcp.notify('notifications/cancelled', { requestId: 1 })
  await vi.waitFor(() => expect(log()[0]).toMatchObject({ decision: 'canceled' }))
  expect(service.approvals()).toEqual([])
})

test('an unknown or changed host key is refused and never saved', async () => {
  const id = openHost([{ command: 'id', pty: false, stdin: '' }])
  const key = `127.0.0.1:${host.port}`
  store.setKnownHost(key, 'SHA256:other')
  expect(await mcp.fail({ host: id, command: 'id' })).toContain('has changed')
  expect(store.getKnownHost(key)).toBe('SHA256:other')

  const fresh = await startFakeHost()
  const freshId = addHost(fresh.port, 'fresh')
  store.setAgentAccess(freshId, { enabled: true, auto: false, allow: [{ command: 'id', pty: false, stdin: '' }] })
  expect(await mcp.fail({ host: freshId, command: 'id' })).toContain('not trusted yet')
  expect(store.getKnownHost(`127.0.0.1:${fresh.port}`)).toBeUndefined()
  expect([...host.commands, ...fresh.commands]).toEqual([])
  fresh.close()
})

describe('jump hosts', () => {
  const ID: AgentCommand = { command: 'id', pty: false, stdin: '' }
  let jump: FakeHost
  let id: string

  /** Puts a host that is off for agents in front of the open one. */
  function jumpThrough(label: string, patch: Partial<HostInput> = {}): string {
    const jumpId = addHost(jump.port, label)
    store.saveHost({ ...saved(jumpId), hostname: 'localhost', ...patch })
    store.saveHost({ ...saved(id), jumpHostId: jumpId })
    open()
    return jumpId
  }
  /** Access ends when the host or a jump host changes, so it's set again. */
  const open = (): unknown => store.setAgentAccess(id, { enabled: true, auto: false, allow: [ID] })
  function saved(hostId: string): HostInput {
    const { createdAt: _createdAt, lastConnectedAt: _last, ...fields } = store.getHost(hostId)!
    return { ...fields, icon: '', jumpHostId: fields.jumpHostId ?? '' }
  }
  const trustJump = (key = jump.fingerprint): void => store.setKnownHost(`localhost:${jump.port}`, key)

  beforeEach(async () => {
    jump = await startFakeHost()
    id = openHost([ID])
  })
  afterEach(() => jump.close())

  test('a command runs through one that is off for agents', async () => {
    jumpThrough('bastion')
    trustJump()
    expect(await mcp.run({ host: id, command: 'id' })).toMatchObject({ stdout: 'out\n', exitCode: 3 })
    expect(jump.commands).toEqual([])
    // Errors of the target itself keep their details.
    store.setKnownHost(`127.0.0.1:${host.port}`, 'SHA256:other')
    expect(await mcp.fail({ host: id, command: 'id' })).toContain('Host key of prod has changed')
  })

  // With an empty label, messages name a host by its address.
  test.each(['bastion', ''])('its name and address never reach the agent (label "%s")', async (label) => {
    const twoFactor = await startFakeHost('2fa')
    store.setKnownHost(`localhost:${twoFactor.port}`, twoFactor.fingerprint)
    const secrets = [
      'bastion',
      'localhost',
      String(jump.port),
      String(twoFactor.port),
      'hidden.invalid',
      'ECONN',
      'ENOTFOUND'
    ]
    const refused = async (agentSees: string, logged: string): Promise<void> => {
      const error = await mcp.fail({ host: id, command: 'id' })
      expect(error).toContain(agentSees)
      for (const secret of secrets) expect(error).not.toContain(secret)
      expect(log()[0]!.error).toContain(logged)
    }
    const name = label || 'localhost'

    jumpThrough(label)
    await refused('not trusted yet', `host key of ${name} is not trusted`)
    expect(store.getKnownHost(`localhost:${jump.port}`)).toBeUndefined()

    trustJump('SHA256:other')
    await refused('has changed', `Host key of ${name} has changed`)

    trustJump()
    jumpThrough(label, { port: twoFactor.port, password: null })
    await refused('from a person', `Logging in to ${name}`)

    jumpThrough(label, { username: 'x', auth: 'key', password: null, privateKey: 'not a key' })
    await refused('through its jump host', `Jump host ${name}`)

    jumpThrough(label, { hostname: 'hidden.invalid' })
    await refused('through its jump host', 'hidden.invalid')

    // A jump host behind another jump host.
    const second = jumpThrough(label)
    const first = addHost(1, label)
    store.saveHost({ ...saved(first), hostname: 'localhost' })
    store.saveHost({ ...saved(second), jumpHostId: first })
    open()
    await refused('through its jump host', `Jump host ${name}: Jump host ${name}`)

    // The jump host works but can't reach the target.
    jumpThrough(label)
    store.saveHost({ ...saved(id), port: 1 })
    open()
    await refused('through its jump host', `${name} could not reach`)
    expect(host.commands).toEqual([])
    twoFactor.close()
  })
})

test('a login that needs a person fails with a clear error', async () => {
  const twoFactor = await startFakeHost('2fa')
  const id = addHost(twoFactor.port, '2fa', null)
  store.setKnownHost(`127.0.0.1:${twoFactor.port}`, twoFactor.fingerprint)
  store.setAgentAccess(id, { enabled: true, auto: false, allow: [{ command: 'id', pty: false, stdin: '' }] })
  expect(await mcp.fail({ host: id, command: 'id' })).toContain('2FA code from a person')
  expect(log()[0]).toMatchObject({
    decision: 'allowed',
    exitCode: null,
    error: expect.stringContaining('2FA') as string
  })
  twoFactor.close()
})

test('time and output are limited', async () => {
  const allow = ['hang', 'big'].map((command) => ({ command, pty: false, stdin: '' }))
  const id = openHost(allow)
  const [hang, big] = await Promise.all([
    mcp.run({ host: id, command: 'hang', timeoutSeconds: 1 }),
    mcp.run({ host: id, command: 'big' })
  ])
  expect(hang).toMatchObject({ timedOut: true, exitCode: null })
  expect(big).toMatchObject({ truncated: true, exitCode: 0 })
  expect(big.stdout).toHaveLength(64 * 1024)
  expect(big.stdout.endsWith('THE END')).toBe(true)
})

test('access that can’t be read is off', async () => {
  const id = openHost([DEPLOY])
  const file = join(dir, 'nyassha-data.json')
  const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  writeFileSync(file, JSON.stringify({ ...data, agentAccess: 'enc:bm90IGpzb24=' }))
  store = new Store(dir)
  server.close()
  await start(400)
  expect(JSON.parse((await mcp.call('list_hosts')).content[0].text)).toEqual({ hosts: [] })
  expect(await mcp.fail({ host: id, command: `deploy ${HASH}`, pty: true, stdin: 'y\n' })).toContain('no access')
})

test('a closed app gives a clear error', async () => {
  server.close()
  expect(await mcp.fail({ host: 'x', command: 'id' })).toContain('Nyassha is not running')
})

test('access survives a restart, is unreadable in the file and ends with the host', () => {
  const id = openHost([DEPLOY])
  const file = join(dir, 'nyassha-data.json')
  expect(readFileSync(file, 'utf8')).not.toContain('deploy')
  expect(new Store(dir).getAgentAccess()).toEqual({ [id]: { enabled: true, auto: false, allow: [DEPLOY] } })

  store.deleteHost(id)
  expect(new Store(dir).getAgentAccess()).toEqual({})

  // Written by hand instead of by the app: ignored.
  const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  for (const forged of [
    { [id]: { enabled: true, auto: false, allow: [] } },
    'enc:bm90IGpzb24=',
    '{"x":{"enabled":true}}'
  ]) {
    writeFileSync(file, JSON.stringify({ ...data, agentAccess: forged }))
    expect(new Store(dir).effectiveAgentAccess()).toEqual({})
  }
})

test('data from before the rename still loads, with agents off', () => {
  const old = mkdtempSync(join(tmpdir(), 'nya-old-'))
  const saved = { id: 'h1', label: 'old', group: '', hostname: 'example.test', port: 22, username: 'u', auth: 'agent' }
  writeFileSync(join(old, LEGACY_DATA_FILE), JSON.stringify({ version: 1, hosts: [saved], secrets: {} }))
  const legacy = new Store(old)
  expect(legacy.getHosts()).toMatchObject([saved])
  expect(legacy.getAgentAccess()).toEqual({})
  rmSync(old, { recursive: true })
})

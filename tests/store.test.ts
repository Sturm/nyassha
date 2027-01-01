// A failed save of agent access must change neither the memory nor the file.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { HostInput } from '../src/shared/types'
import { dataFile } from '../src/main/legacy'
import { Store } from '../src/main/store'

const encryptString = vi.hoisted(() => vi.fn((s: string) => Buffer.from(s).map((b) => b ^ 0x5a)))

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString,
    decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString()
  }
}))

const input: HostInput = {
  label: '',
  group: '',
  hostname: 'old',
  port: 22,
  username: 'ubuntu',
  auth: 'password',
  color: '',
  icon: '',
  autoReconnect: false,
  jumpHostId: '',
  password: 'secret'
}
const ON = { enabled: true, allow: [{ command: 'id', pty: false, stdin: '' }] }
const OFF = { enabled: false, allow: [] }

let dir: string
let store: Store
let id: string
let viaId: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nya-store-'))
  store = new Store(dir)
  id = store.saveHost(input).id
  viaId = store.saveHost({ ...input, hostname: 'via', jumpHostId: id }).id
  store.addCommand(id, 'ls')
  store.setAgentAccess(id, ON)
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

const state = (s: Store): unknown =>
  structuredClone({
    hosts: s.getHosts(),
    secrets: [s.getSecrets(id), s.getSecrets(viaId)],
    commands: s.getCommands(),
    access: s.getAgentAccess()
  })

/** Makes the next save fail; returns how to undo it. */
const failures: Record<string, () => () => void> = {
  encryption: () => {
    encryptString.mockImplementationOnce(() => {
      throw new Error('no keychain')
    })
    return () => {}
  },
  disk: () => {
    // A directory in place of the temporary file can't be written to.
    const tmp = dataFile(dir) + '.tmp'
    mkdirSync(tmp)
    return () => rmSync(tmp, { recursive: true })
  }
}

describe.each(Object.keys(failures))('when %s fails', (kind) => {
  function expectUnchanged(change: () => void): void {
    const before = state(store)
    const file = readFileSync(dataFile(dir), 'utf8')
    const restore = failures[kind]!()
    expect(change).toThrow()
    restore()
    expect(state(store)).toEqual(before)
    expect(readFileSync(dataFile(dir), 'utf8')).toBe(file)
    // A later, unrelated save must not bring half of the failed one to disk.
    store.saveSettings({ fontSize: 15 })
    expect(state(new Store(dir))).toEqual(before)
  }

  test('agent access stays as it was, and switching off again works', () => {
    store.saveHost({ ...input, id, hostname: 'new' })
    expectUnchanged(() => store.setAgentAccess(id, OFF))
    store.setAgentAccess(id, OFF)
    expect(new Store(dir).getAgentAccess()).toEqual({ [id]: OFF })
  })

  test('deleting a host changes nothing, and deleting again works', () => {
    expectUnchanged(() => store.deleteHost(id))
    store.deleteHost(id)
    for (const s of [store, new Store(dir)]) {
      expect(s.getHosts().map((h) => [h.id, h.jumpHostId])).toEqual([[viaId, '']])
      expect(s.getSecrets(id)).toEqual({})
      expect(s.getCommands()).toEqual({})
      expect(s.getAgentAccess()).toEqual({})
    }
  })
})

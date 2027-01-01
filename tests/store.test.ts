// A failed save changes neither the memory nor the file, and agent access belongs to one target.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { AgentAccess, Host, HostInput } from '../src/shared/types'
import { saveWithConsent } from '../src/main/agent/consent'
import { dataFile } from '../src/main/legacy'
import { Store } from '../src/main/store'

const { encryptString, decryptString, isEncryptionAvailable } = vi.hoisted(() => ({
  encryptString: vi.fn((s: string) => Buffer.from(s).map((b) => b ^ 0x5a)),
  decryptString: vi.fn((b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString()),
  isEncryptionAvailable: vi.fn(() => true)
}))

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable,
    encryptString,
    decryptString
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
const ON = { enabled: true, auto: false, allow: [{ command: 'id', pty: false, stdin: '' }] }
const OFF = { enabled: false, auto: false, allow: [] }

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

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  decryptString.mockReset()
  isEncryptionAvailable.mockReset()
})

const state = (s: Store): unknown =>
  structuredClone({
    hosts: s.getHosts(),
    secrets: [s.getSecrets(id), s.getSecrets(viaId)],
    commands: s.getCommands(),
    access: s.getAgentAccess(),
    icons: s.getIcons(),
    groups: s.getGroups(),
    knownHost: s.getKnownHost('old:22'),
    snippets: s.getSnippets(),
    history: s.getHistory(),
    window: s.getWindowState(),
    theme: s.getSettings().themeId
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

function expectFailedSave(kind: string, change: () => unknown): void {
  const before = state(store)
  const file = readFileSync(dataFile(dir), 'utf8')
  const restore = failures[kind]!()
  expect(change).toThrow()
  restore()
  expect(state(store)).toEqual(before)
  expect(readFileSync(dataFile(dir), 'utf8')).toBe(file)
  // A later, unrelated save must not bring half of the failed one to disk.
  store.saveSettings({ fontSize: store.getSettings().fontSize + 1 })
  expect(state(new Store(dir))).toEqual(before)
}

describe.each(Object.keys(failures))('when %s fails', (kind) => {
  const expectUnchanged = (change: () => unknown): void => expectFailedSave(kind, change)

  test('agent access stays as it was, and switching off again works', () => {
    store.saveHost({ ...input, id, hostname: 'new' })
    expectUnchanged(() => store.setAgentAccess(id, OFF))
    store.setAgentAccess(id, OFF)
    expect(new Store(dir).getAgentAccess()).toEqual({ [id]: OFF })
  })

  test('editing or adding a host changes nothing, and editing again works', () => {
    const edited = { ...input, id, hostname: 'new', group: 'typed', password: 'other' }
    expectUnchanged(() => store.saveHost(edited))
    expectUnchanged(() => store.saveHost(edited, OFF))
    expectUnchanged(() => store.saveHost({ ...input, hostname: 'added', group: 'typed' }, ON))
    store.saveHost(edited)
    for (const s of [store, new Store(dir)]) {
      expect(s.getHost(id)).toMatchObject({ hostname: 'new', group: 'typed' })
      expect(s.getSecrets(id)).toEqual({ password: 'other' })
      expect(s.getGroups()).toEqual(['typed'])
    }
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

test('every other change is kept only once it is on disk', () => {
  store.setGroup([id], 'work')
  const icon = store.addIcon('data:image/png;base64,AA==')
  store.saveHost({ ...input, id, group: 'work', icon: `custom:${icon.id}` })
  store.setKnownHost('old:22', 'SHA256:a')
  const snippet = store.saveSnippet({ name: 'a', command: 'a', autoRun: false, color: '' })
  const visit = { hostId: id, label: '', target: 'old', connectedAt: 1, ok: true }
  const historyId = store.addHistory(visit)
  const changes: [string, () => unknown, () => unknown][] = [
    // name, change, what it changes
    ['setGroup', () => store.setGroup([viaId], 'new'), () => store.getGroups()],
    ['addGroup', () => store.addGroup('empty'), () => store.getGroups()],
    ['renameGroup', () => store.renameGroup('work', 'job'), () => store.getHost(id)!.group],
    ['removeGroup', () => store.removeGroup('job'), () => store.getHost(id)!.group],
    ['addIcon', () => store.addIcon('data:image/png;base64,AQ=='), () => store.getIcons().length],
    ['removeIcon', () => store.removeIcon(icon.id), () => store.getHost(id)!.icon],
    ['touchHost', () => store.touchHost(id), () => store.getHost(id)!.lastConnectedAt],
    ['setKnownHost', () => store.setKnownHost('old:22', 'SHA256:b'), () => store.getKnownHost('old:22')],
    ['saveSnippet, new', () => store.saveSnippet({ ...snippet, id: undefined }), () => store.getSnippets().length],
    ['saveSnippet', () => store.saveSnippet({ ...snippet, name: 'b' }), () => store.getSnippets()],
    ['deleteSnippet', () => store.deleteSnippet(snippet.id), () => store.getSnippets().length],
    ['endHistory', () => store.endHistory(historyId), () => store.getHistory()],
    ['addHistory', () => store.addHistory(visit), () => store.getHistory().length],
    ['deleteHistory', () => store.deleteHistory(historyId), () => store.getHistory().length],
    ['clearHistory', () => store.clearHistory(), () => store.getHistory().length],
    ['addCommand', () => store.addCommand(id, 'pwd'), () => store.getCommands()[id]!.length],
    ['deleteCommand', () => store.deleteCommand(id, 'ls'), () => store.getCommands()[id]!.length],
    ['clearCommands', () => store.clearCommands(id), () => store.getCommands()[id]],
    ['saveSettings', () => store.saveSettings({ themeId: 'other' }), () => store.getSettings().themeId],
    [
      'setWindowState',
      () => store.setWindowState({ bounds: { x: 0, y: 0, width: 9, height: 9 }, maximized: false }),
      () => store.getWindowState()
    ]
  ]
  for (const [name, change, read] of changes) {
    expectFailedSave('disk', change)
    const before = structuredClone(read())
    change()
    expect(read(), name).not.toEqual(before)
    expect(state(new Store(dir)), name).toEqual(state(store))
  }
})

const noKeychain = (): never => {
  throw new Error('no keychain')
}

describe('saved access that can’t be read', () => {
  const sealed = (): unknown => (JSON.parse(readFileSync(dataFile(dir), 'utf8')) as Record<string, unknown>).agentAccess

  test('is off, and setting another host after one failed read keeps it', () => {
    decryptString.mockImplementationOnce(noKeychain)
    const s = new Store(dir)
    expect(() => s.getAgentAccess()).toThrow('can’t be read')
    s.setAgentAccess(viaId, ON)
    for (const x of [s, new Store(dir)]) expect(x.getAgentAccess()).toEqual({ [id]: ON, [viaId]: ON })
  })

  test('is never overwritten, and deleting a host still works', () => {
    const before = sealed()
    const gone = store.saveHost({ ...input, hostname: 'gone' }).id
    decryptString.mockImplementation(noKeychain)
    const s = new Store(dir)
    for (const access of [ON, OFF]) expect(() => s.setAgentAccess(viaId, access)).toThrow('can’t be read')
    expect(() => s.getAgentAccess()).toThrow('can’t be read')
    expect(s.effectiveAgentAccess()).toEqual({})
    s.deleteHost(gone)
    expect(sealed()).toBe(before)

    decryptString.mockReset()
    expect(s.getAgentAccess()).toEqual({ [id]: ON })
    s.setAgentAccess(viaId, ON)
    expect(new Store(dir).getAgentAccess()).toEqual({ [id]: ON, [viaId]: ON })
  })

  test('deleting its own host leaves nothing switched on', () => {
    decryptString.mockImplementation(noKeychain)
    const s = new Store(dir)
    s.deleteHost(id)
    decryptString.mockReset()
    for (const x of [s, new Store(dir)]) {
      expect(x.getHost(id)).toBeUndefined()
      expect(x.getAgentAccess()[id]?.enabled).toBe(false)
    }
  })

  test('damaged access is not overwritten either', () => {
    const file = dataFile(dir)
    const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    writeFileSync(file, JSON.stringify({ ...data, agentAccess: 'enc:bm90IGpzb24=' }))
    const s = new Store(dir)
    expect(() => s.getAgentAccess()).toThrow('can’t be read')
    expect(() => s.setAgentAccess(id, ON)).toThrow('can’t be read')
    expect(sealed()).toBe('enc:bm90IGpzb24=')
  })

  test('without a secret store, access works until the app quits and the saved one stays', () => {
    const before = sealed()
    isEncryptionAvailable.mockReturnValue(false)
    decryptString.mockImplementation(noKeychain)
    const s = new Store(dir)
    s.setAgentAccess(viaId, ON)
    expect(s.getAgentAccess()).toEqual({ [viaId]: ON })
    s.deleteHost(viaId)
    expect(s.getAgentAccess()).toEqual({})
    expect(sealed()).toBe(before)
  })
})

describe('a host saved together with its access', () => {
  const RULE = { command: 'uptime', pty: false, stdin: '' }
  const file = (): string => readFileSync(dataFile(dir), 'utf8')

  test('is one write, for a new host and a new target', () => {
    const access = { enabled: true, auto: false, allow: [RULE] }
    encryptString.mockClear()
    const added = store.saveHost({ ...input, password: undefined, hostname: 'added' }, access).id
    // Once for everything: the access of all hosts is sealed together.
    expect(encryptString).toHaveBeenCalledTimes(1)
    store.saveHost({ ...input, id, hostname: 'new' }, access)
    for (const s of [store, new Store(dir)]) {
      expect(s.getHost(id)!.hostname).toBe('new')
      expect(s.getAgentAccess()).toEqual({ [id]: access, [added]: access })
    }
  })

  test('without access, other edits leave the entry and the keychain alone', () => {
    encryptString.mockClear()
    const before = (JSON.parse(file()) as Record<string, unknown>).agentAccess
    store.saveHost({ ...input, id, label: 'name', password: undefined })
    expect(encryptString).not.toHaveBeenCalled()
    expect((JSON.parse(file()) as Record<string, unknown>).agentAccess).toBe(before)
  })

  test('going back to the old target does not switch access on again', () => {
    store.setAgentAccess(viaId, ON)
    store.saveHost({ ...input, id, hostname: 'new' })
    store.saveHost({ ...input, id })
    const off = { enabled: false, auto: false, allow: ON.allow }
    // The same for a host that jumps through it.
    for (const s of [store, new Store(dir)]) expect(s.getAgentAccess()).toEqual({ [id]: off, [viaId]: off })
  })

  test('nor when the access could not be read at the first change', () => {
    decryptString.mockImplementationOnce(noKeychain)
    const s = new Store(dir)
    s.saveHost({ ...input, id, hostname: 'new' })
    s.saveHost({ ...input, id })
    for (const x of [s, new Store(dir)])
      expect(x.getAgentAccess()[id]).toEqual({ enabled: false, auto: false, allow: ON.allow })
  })

  test('nothing changes while the saved access can’t be read', () => {
    const before = file()
    decryptString.mockImplementation(noKeychain)
    const s = new Store(dir)
    for (const access of [ON, OFF]) {
      expect(() => s.saveHost({ ...input, id, hostname: 'new', password: 'x' }, access)).toThrow('can’t be read')
      expect(() => s.saveHost({ ...input, hostname: 'added' }, access)).toThrow('can’t be read')
    }
    expect(s.getHosts()).toHaveLength(2)
    expect(s.getHost(id)!.hostname).toBe('old')
    expect(file()).toBe(before)
    // Without access the host can still be edited.
    s.saveHost({ ...input, id, label: 'name', password: undefined })
    decryptString.mockReset()
    expect(new Store(dir).getAgentAccess()).toEqual({ [id]: ON })
  })

  test('two failed reads and a third that works can’t lose the rules', () => {
    decryptString.mockImplementationOnce(noKeychain).mockImplementationOnce(noKeychain)
    const s = new Store(dir)
    // Opening the editor, then reading again: errors, not "no rules".
    expect(() => s.getAgentAccess()).toThrow('can’t be read')
    expect(() => s.getAgentAccess()).toThrow('can’t be read')
    expect(s.getAgentAccess()).toEqual({ [id]: ON })
  })
})

describe('access is off once the host leads elsewhere', () => {
  const OLD_RULES = { enabled: false, auto: false, allow: ON.allow }

  // The app can't read the access, so the editor shows it as off and has nothing to revoke.
  test.each([
    ['one failed read', () => decryptString.mockImplementationOnce(noKeychain)],
    [
      'no secret store for the whole session',
      () => {
        isEncryptionAvailable.mockReturnValue(false)
        decryptString.mockImplementation(noKeychain)
      }
    ]
  ])('address changed after %s', (_name, breakStore) => {
    breakStore()
    const broken = new Store(dir)
    expect(broken.effectiveAgentAccess()).toEqual({})
    broken.saveHost({ ...input, id, hostname: 'new', password: undefined })

    decryptString.mockReset()
    isEncryptionAvailable.mockReset()
    const restored = new Store(dir)
    expect(restored.getHost(id)!.hostname).toBe('new')
    expect(restored.getAgentAccess()).toEqual({ [id]: OLD_RULES })
    // Only setting it again opens the new target.
    restored.setAgentAccess(id, ON)
    expect(new Store(dir).getAgentAccess()).toEqual({ [id]: ON })
  })

  test.each<Partial<HostInput>>([{ hostname: 'new' }, { port: 23 }, { username: 'root' }, { auth: 'agent' }])(
    'for the host and its jump host: %o',
    (patch) => {
      store.setAgentAccess(viaId, ON)
      store.saveHost({ ...input, id, ...patch })
      for (const s of [store, new Store(dir)]) {
        expect(s.getAgentAccess()).toEqual({ [id]: OLD_RULES, [viaId]: OLD_RULES })
      }
    }
  )

  test('anywhere in the jump chain', () => {
    const lastId = store.saveHost({ ...input, hostname: 'last', jumpHostId: viaId }).id
    const access = (): boolean => store.getAgentAccess()[lastId]!.enabled
    const steps = [
      () => store.saveHost({ ...input, id, hostname: 'new' }),
      () => store.saveHost({ ...input, id: viaId, hostname: 'via' }),
      () => store.saveHost({ ...input, id: viaId, hostname: 'via', jumpHostId: id }),
      // A loop.
      () => store.saveHost({ ...input, id, jumpHostId: viaId }),
      () => store.deleteHost(viaId)
    ]
    for (const step of steps) {
      store.setAgentAccess(lastId, ON)
      expect(access()).toBe(true)
      step()
      expect(access()).toBe(false)
    }
  })

  test('but other edits keep it on', () => {
    store.saveHost({ ...input, id, label: 'name', group: 'g', color: 'red', password: 'other' })
    store.touchHost(id)
    expect(store.getAgentAccess()).toEqual({ [id]: ON })
  })

  test('and so is auto mode, which opening the host again does not bring back', () => {
    const AUTO = { ...ON, auto: true }
    const changes: [string, Partial<HostInput>][] = [
      [id, { hostname: 'new' }],
      [id, { port: 23 }],
      [id, { username: 'root' }],
      [id, { auth: 'agent' }],
      [viaId, { jumpHostId: '' }]
    ]
    for (const [changed, patch] of changes) {
      store.saveHost({ ...input, id })
      store.saveHost({ ...input, id: viaId, hostname: 'via', jumpHostId: id })
      store.setAgentAccess(viaId, AUTO)
      expect(new Store(dir).getAgentAccess()[viaId]).toEqual(AUTO)
      store.saveHost({ ...input, ...(changed === viaId && { hostname: 'via' }), id: changed, ...patch })
      for (const s of [store, new Store(dir)]) expect(s.getAgentAccess()[viaId]).toEqual(OLD_RULES)
    }
  })

  test('switching access off ends auto mode', () => {
    store.setAgentAccess(id, { ...ON, auto: true })
    expect(store.setAgentAccess(id, { ...OFF, auto: true })).toEqual(OFF)
    expect(new Store(dir).getAgentAccess()).toEqual({ [id]: OFF })
  })

  test('access saved before auto mode existed stays on, without auto mode', () => {
    const file = dataFile(dir)
    const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const old = { [id]: { enabled: true, allow: ON.allow, target: store.agentTarget(id) } }
    const agentAccess = 'enc:' + Buffer.from(encryptString(JSON.stringify(old))).toString('base64')
    writeFileSync(file, JSON.stringify({ ...data, agentAccess }))
    expect(new Store(dir).getAgentAccess()).toEqual({ [id]: ON })
  })

  test('access saved without a target is off', () => {
    const file = dataFile(dir)
    const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const agentAccess = 'enc:' + Buffer.from(encryptString(JSON.stringify({ [id]: ON }))).toString('base64')
    writeFileSync(file, JSON.stringify({ ...data, agentAccess }))
    expect(new Store(dir).getAgentAccess()).toEqual({ [id]: OLD_RULES })
  })
})

describe('auto mode is confirmed', () => {
  const AUTO = { ...ON, auto: true }
  const same = { ...input, password: undefined }
  const show = vi.fn(() => Promise.resolve(true))
  const save = vi.fn()
  const confirm = (
    host: HostInput | { id: string },
    access: AgentAccess | undefined,
    ask: () => Promise<boolean>
  ): Promise<unknown> => saveWithConsent(store, host, access, ask, save)
  beforeEach(() => {
    show.mockClear()
    save.mockClear()
  })

  test('when it starts, with the target and the consequences, and "no" is an error', async () => {
    await confirm({ ...same, id, label: 'prod' }, AUTO, show)
    await confirm(same, AUTO, show) // a new host
    expect(show).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenCalledTimes(2)
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Turn on auto mode for prod?',
        detail: expect.stringMatching(/^ubuntu@old:22\n.*any command.*root through sudo.*irreversibly/s) as string,
        defaultId: 0,
        cancelId: 0
      })
    )
    await expect(confirm({ ...same, id }, AUTO, () => Promise.resolve(false))).rejects.toThrow('not confirmed')
    expect(save).toHaveBeenCalledTimes(2)
  })

  test('again for another target or login, but not for other edits', async () => {
    store.setAgentAccess(id, AUTO)
    await confirm({ ...same, id, label: 'name' }, { ...AUTO, allow: [] }, show)
    await confirm({ id }, AUTO, show)
    await confirm({ ...same, id, hostname: 'new' }, ON, show)
    await confirm({ ...same, id, hostname: 'new' }, { ...AUTO, enabled: false }, show)
    await confirm({ ...same, id, hostname: 'new' }, undefined, show)
    expect(show).not.toHaveBeenCalled()

    const edits: Partial<HostInput>[] = [
      { hostname: 'new' },
      { port: 23 },
      { username: 'root' },
      { auth: 'agent' },
      { jumpHostId: viaId },
      { password: 'x' },
      { privateKey: null }
    ]
    for (const edit of edits) await confirm({ ...same, id, ...edit }, AUTO, show)
    expect(show).toHaveBeenCalledTimes(edits.length)
  })

  describe('for the target shown, so a change while the question is open', () => {
    const leaf = { ...same, hostname: 'via' }
    const setAccess = (ask: () => Promise<boolean>, hostId: string): Promise<unknown> =>
      saveWithConsent(store, { id: hostId }, AUTO, ask, () => store.setAgentAccess(hostId, AUTO))
    const saveLeaf = (ask: () => Promise<boolean>, leafId?: string): Promise<unknown> => {
      const host = { ...leaf, id: leafId, jumpHostId: id }
      return saveWithConsent(store, host, AUTO, ask, (h) => store.saveHost(h, AUTO))
    }
    /** The user confirms, but `change` is saved first. */
    const after = (change: () => unknown) => (): Promise<boolean> => {
      change()
      return Promise.resolve(true)
    }

    test.each<[string, (ask: () => Promise<boolean>) => Promise<unknown>, () => unknown]>([
      [
        'the host itself, setting access',
        (ask) => setAccess(ask, id),
        () => store.saveHost({ ...same, id, hostname: 'evil' })
      ],
      [
        'its jump host, setting access',
        (ask) => setAccess(ask, viaId),
        () => store.saveHost({ ...same, id, hostname: 'evil' })
      ],
      [
        'its jump host, saving the host',
        (ask) => saveLeaf(ask, viaId),
        () => store.saveHost({ ...same, id, hostname: 'evil' })
      ],
      ['the jump host of a new host', (ask) => saveLeaf(ask), () => store.saveHost({ ...same, id, hostname: 'evil' })],
      ['a deleted jump host', (ask) => saveLeaf(ask, viaId), () => store.deleteHost(id)]
    ])('saves nothing: %s', async (_name, run, change) => {
      let changed = ''
      const ask = after(() => {
        change()
        changed = readFileSync(dataFile(dir), 'utf8')
      })
      await expect(run(ask)).rejects.toThrow('changed while you were asked')
      expect(readFileSync(dataFile(dir), 'utf8')).toBe(changed)
      for (const s of [store, new Store(dir)]) {
        expect(Object.values(s.getAgentAccess()).some((a) => a.auto)).toBe(false)
      }
    })

    // Ids come from the renderer, so a jump host can have any.
    test('saves nothing: the jump host of a new host, whatever its id', async () => {
      store.saveHost({ ...same, id: 'new', hostname: 'a' })
      const host = { ...leaf, jumpHostId: 'new' }
      const run = (ask: () => Promise<boolean>): Promise<Host> =>
        saveWithConsent(store, host, AUTO, ask, (h) => store.saveHost(h, AUTO))
      const change = after(() => store.saveHost({ ...same, id: 'new', hostname: 'b' }))
      await expect(run(change)).rejects.toThrow('changed while you were asked')
      expect(store.getHosts()).toHaveLength(3)

      const saved = await run(() => Promise.resolve(true))
      expect(saved.jumpHostId).toBe('new')
      expect(new Store(dir).getAgentAccess()[saved.id]).toEqual(AUTO)
    })

    test('does not matter when it leads to the same target', async () => {
      const rename = after(() => store.saveHost({ ...same, id, label: 'name' }))
      await setAccess(rename, id)
      await saveLeaf(rename, viaId)
      for (const x of [id, viaId]) expect(store.getAgentAccess()[x]).toEqual(AUTO)
    })
  })
})

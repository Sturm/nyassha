import { safeStorage, type Rectangle } from 'electron'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dataFile } from './legacy'
import { storedAgentAccessMap, type StoredAgentAccess } from './schemas'
import type {
  AgentAccess,
  CommandEntry,
  CustomIcon,
  GroupsUpdate,
  HistoryEntry,
  Host,
  HostInput,
  Settings,
  Snippet
} from '../shared/types'

// `icon` and `jumpHostId` are missing in hosts saved before they existed.
export type StoredHost = Omit<Host, 'hasPassword' | 'hasKey' | 'hasPassphrase' | 'icon' | 'jumpHostId'> & {
  icon?: string
  jumpHostId?: string
}
type SecretField = 'password' | 'privateKey' | 'passphrase'
export type Secrets = Partial<Record<SecretField, string>>

interface DataFile {
  version: 1
  hosts: StoredHost[]
  // Encrypted with safeStorage (Keychain / DPAPI / libsecret).
  secrets: Record<string, Partial<Record<SecretField, string>>>
  snippets: Snippet[]
  history: HistoryEntry[]
  settings: Settings
  knownHosts: Record<string, string>
  // Commands typed in terminal sessions, per host id, newest first.
  commands: Record<string, CommandEntry[]>
  // Ids of built-in snippets already added once, so a deleted one stays deleted.
  seededSnippets?: string[]
  // Named groups, so a group can exist before any host is in it.
  groups?: string[]
  // Images added to the host icon gallery.
  icons?: CustomIcon[]
  window?: { bounds: Rectangle; maximized: boolean }
  // Agent access per host id, as encrypted JSON: a program that can edit this
  // file (such as the agent itself) can't switch a host on or extend its allowlist.
  agentAccess?: string
}

const MAX_HISTORY = 200
const MAX_COMMANDS = 500
const MAX_ICONS = 200
const ACCESS_UNREADABLE =
  'The saved agent access can’t be read, so it can’t be shown or changed now. Unlock the system keychain and try again.'

// Snippets every install starts with. Each is added once; the user may edit or delete it.
const DEFAULT_SNIPPETS: Snippet[] = [
  { id: 'default-claude', name: 'Run Claude', command: 'claude', autoRun: true, color: '#d97757' }
]

const defaultFont =
  process.platform === 'darwin'
    ? 'Menlo, Monaco, monospace'
    : process.platform === 'win32'
      ? 'Cascadia Mono, Consolas, monospace'
      : "'DejaVu Sans Mono', 'Ubuntu Mono', monospace"

export const defaultSettings: Settings = {
  themeId: 'midnight',
  fontFamily: defaultFont,
  fontSize: 14,
  lineHeight: 1.15,
  cursorStyle: 'block',
  cursorBlink: true,
  scrollback: 10000,
  copyOnSelect: false,
  keepAliveInterval: 15,
  autoUpdate: true,
  collapsedGroups: []
}

function encrypt(value: string): string {
  return 'enc:' + safeStorage.encryptString(value).toString('base64')
}

function decrypt(value: string): string | undefined {
  try {
    if (value.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'))
    // Legacy: older versions stored secrets as plain base64 when no keyring was available.
    if (value.startsWith('b64:')) return Buffer.from(value.slice(4), 'base64').toString('utf8')
  } catch {
    // e.g. data copied from another machine, so the OS key doesn't match
  }
  return undefined
}

// Early builds stored plain strings without a time; their time shows as unknown (0).
function normalizeCommands(raw: unknown): Record<string, CommandEntry[]> {
  if (!raw || typeof raw !== 'object') return {}
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown[]>).map(([hostId, list]) => [
      hostId,
      (Array.isArray(list) ? list : []).map((c) =>
        typeof c === 'string' ? { command: c, at: 0 } : (c as CommandEntry)
      )
    ])
  )
}

export class Store {
  private file: string
  private data: Readonly<DataFile>
  // Without an OS secret store (e.g. Linux without a keyring) secrets are never
  // written to disk; they live in memory until the app quits.
  readonly secretsEncrypted = safeStorage.isEncryptionAvailable()
  private sessionSecrets: Record<string, Secrets> = {}
  // Decrypted on first use, so the keychain isn't touched at startup.
  private agentAccess: Record<string, StoredAgentAccess> | undefined

  constructor(dir: string) {
    this.file = dataFile(dir)
    this.data = this.load()
    this.migrateLegacySecrets()
    this.seedSnippets()
  }

  private seedSnippets(): void {
    const seeded = new Set(this.data.seededSnippets)
    const missing = DEFAULT_SNIPPETS.filter((s) => !seeded.has(s.id))
    if (!missing.length) return
    const snippets = [...this.data.snippets]
    for (const s of missing) {
      if (!snippets.some((x) => x.id === s.id)) snippets.unshift({ ...s })
      seeded.add(s.id)
    }
    this.save({ snippets, seededSnippets: [...seeded] })
  }

  private migrateLegacySecrets(): void {
    let changed = false
    const secrets = structuredClone(this.data.secrets)
    for (const [hostId, stored] of Object.entries(secrets)) {
      for (const key of Object.keys(stored) as SecretField[]) {
        const raw = stored[key]
        if (!raw?.startsWith('b64:')) continue
        const value = decrypt(raw)
        if (value && this.secretsEncrypted) stored[key] = encrypt(value)
        else {
          if (value) (this.sessionSecrets[hostId] ??= {})[key] = value
          delete stored[key]
        }
        changed = true
      }
    }
    if (changed) this.save({ secrets })
  }

  private load(): DataFile {
    const empty: DataFile = {
      version: 1,
      hosts: [],
      secrets: {},
      snippets: [],
      history: [],
      settings: { ...defaultSettings },
      knownHosts: {},
      commands: {}
    }
    if (!existsSync(this.file)) return empty
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<DataFile>
      return {
        ...empty,
        ...parsed,
        settings: { ...defaultSettings, ...parsed.settings },
        commands: normalizeCommands(parsed.commands),
        // Snippets saved before colors existed have no `color`.
        snippets: ((parsed.snippets ?? []) as (Omit<Snippet, 'color'> & { color?: string })[]).map((s) => ({
          ...s,
          color: s.color ?? ''
        }))
      }
    } catch (err) {
      console.error('Could not read data file, starting fresh:', err)
      renameSync(this.file, this.file + '.broken-' + Date.now())
      return empty
    }
  }

  /** The only way to change `data`: a change takes effect once it is on disk, or not at all. */
  private save(change: Partial<DataFile>): void {
    const data = { ...this.data, ...change }
    const tmp = this.file + '.tmp'
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
    this.data = data
  }

  private toPublic(h: StoredHost): Host {
    const s = { ...this.data.secrets[h.id], ...this.sessionSecrets[h.id] }
    return {
      ...h,
      icon: h.icon ?? '',
      jumpHostId: h.jumpHostId ?? '',
      hasPassword: !!s.password,
      hasKey: !!s.privateKey,
      hasPassphrase: !!s.passphrase
    }
  }

  // --- hosts ---

  getHosts(): Host[] {
    return this.data.hosts.map((h) => this.toPublic(h))
  }

  getHost(id: string): StoredHost | undefined {
    return this.data.hosts.find((h) => h.id === id)
  }

  getSecrets(id: string): Secrets {
    const stored = this.data.secrets[id] ?? {}
    const out: Secrets = { ...this.sessionSecrets[id] }
    for (const key of Object.keys(stored) as SecretField[]) {
      const raw = stored[key]
      const v = raw && decrypt(raw)
      if (v) out[key] = v
    }
    return out
  }

  /**
   * Saves a host, and its agent access if given, in one write: both or nothing. Without `access`
   * its entry stays, but is switched off for good when the host now leads elsewhere.
   */
  saveHost(input: HostInput, access?: AgentAccess): Host {
    const { password, privateKey, passphrase, ...fields } = input
    const id = input.id ?? randomUUID()
    const existing = this.getHost(id)
    const host: StoredHost = {
      ...fields,
      id,
      // A host can't be its own jump host.
      jumpHostId: fields.jumpHostId === id ? '' : fields.jumpHostId,
      port: Number(fields.port) || 22,
      createdAt: existing?.createdAt ?? Date.now(),
      lastConnectedAt: existing?.lastConnectedAt
    }
    const hosts = existing ? this.data.hosts.map((h) => (h.id === id ? host : h)) : [...this.data.hosts, host]

    const secrets = { ...this.data.secrets[id] }
    const session = { ...this.sessionSecrets[id] }
    const apply = (key: SecretField, value: string | null | undefined): void => {
      if (value === undefined) return
      delete secrets[key]
      delete session[key]
      if (value === null || value === '') return
      if (this.secretsEncrypted) secrets[key] = encrypt(value)
      else session[key] = value
    }
    apply('password', password)
    apply('privateKey', privateKey)
    apply('passphrase', passphrase)

    // Keep a group typed in the host editor even after its hosts move out.
    const change = { hosts, groups: this.withGroup(host.group), secrets: { ...this.data.secrets, [id]: secrets } }
    if (access) this.saveWithAccess(change, { ...this.accessAfter(hosts), ...this.boundAccess(id, access, hosts) })
    else if (this.agentTarget(id) === this.agentTarget(id, hosts)) this.save(change)
    // Access that can't be read stays as it is: it's off for the new target anyway.
    else this.saveWithAccess(change, this.storedAgentAccess() && this.accessAfter(hosts))
    this.sessionSecrets[id] = session
    return this.toPublic(host)
  }

  // --- custom host icons ---

  getIcons(): CustomIcon[] {
    return this.data.icons ?? []
  }

  addIcon(data: string): CustomIcon {
    const icons = this.getIcons()
    if (icons.length >= MAX_ICONS) throw new Error(`You can add up to ${MAX_ICONS} icons.`)
    const icon = { id: randomUUID(), data }
    this.save({ icons: [...icons, icon] })
    return icon
  }

  removeIcon(id: string): void {
    this.save({
      icons: this.getIcons().filter((i) => i.id !== id),
      // Hosts that used it go back to the automatic icon.
      hosts: this.data.hosts.map((h) => (h.icon === `custom:${id}` ? { ...h, icon: '' } : h))
    })
  }

  deleteHost(id: string): void {
    const { [id]: _secrets, ...secrets } = this.data.secrets
    const { [id]: _commands, ...commands } = this.data.commands
    const hosts = this.data.hosts
      .filter((h) => h.id !== id)
      // Hosts that jumped through it connect directly again.
      .map((h) => (h.jumpHostId === id ? { ...h, jumpHostId: '' } : h))
    const change = { hosts, secrets, commands }
    // Access that can't be read stays as it is: without its host, the entry is off.
    const access = this.storedAgentAccess() && this.accessAfter(hosts)
    if (access) delete access[id]
    this.saveWithAccess(change, access)
    delete this.sessionSecrets[id]
  }

  // --- groups ---

  /** Stored groups plus any only named on a host (e.g. typed in the host editor). */
  getGroups(): string[] {
    const names = [...(this.data.groups ?? []), ...this.data.hosts.map((h) => h.group.trim())]
    return [...new Set(names.filter(Boolean))]
  }

  /** Stored groups with `name` added, unless it's empty. */
  private withGroup(name: string): string[] {
    return [...new Set([...(this.data.groups ?? []), name.trim()])].filter(Boolean)
  }

  private regroup(ids: string[], group: string, groups: string[]): GroupsUpdate {
    const hosts = this.data.hosts.map((h) => (ids.includes(h.id) ? { ...h, group } : h))
    this.save({ hosts, groups })
    return { hosts: this.getHosts().filter((h) => ids.includes(h.id)), groups: this.getGroups() }
  }

  setGroup(ids: string[], group: string): GroupsUpdate {
    return this.regroup(ids, group.trim(), this.withGroup(group))
  }

  addGroup(name: string): GroupsUpdate {
    return this.setGroup([], name)
  }

  /** Renaming onto an existing group's name merges the two. */
  renameGroup(from: string, to: string): GroupsUpdate {
    const name = to.trim()
    if (!name) return { hosts: [], groups: this.getGroups() }
    const groups = [...new Set((this.data.groups ?? []).map((g) => (g === from ? name : g)).concat(name))]
    return this.regroup(this.idsInGroup(from), name, groups)
  }

  removeGroup(name: string): GroupsUpdate {
    const groups = (this.data.groups ?? []).filter((g) => g !== name)
    return this.regroup(this.idsInGroup(name), '', groups)
  }

  private idsInGroup(name: string): string[] {
    return this.data.hosts.filter((h) => h.group.trim() === name).map((h) => h.id)
  }

  touchHost(id: string): void {
    if (!this.getHost(id)) return
    const lastConnectedAt = Date.now()
    this.save({ hosts: this.data.hosts.map((h) => (h.id === id ? { ...h, lastConnectedAt } : h)) })
  }

  // --- agent access ---

  /** Where connecting to a host really leads: its login and address, then the same for each jump host. */
  agentTarget(hostId: string, hosts = this.data.hosts): string {
    const chain: string[][] = []
    const seen = new Set<string>()
    let id: string | undefined = hostId
    while (id) {
      const h = hosts.find((x) => x.id === id)
      // A deleted jump host or a loop, neither of which can connect.
      if (!h || seen.has(id)) {
        chain.push([id])
        break
      }
      seen.add(id)
      chain.push([id, h.hostname, String(h.port), h.username, h.auth])
      id = h.jumpHostId
    }
    return JSON.stringify(chain)
  }

  /** For the user: throws when the saved access can't be read, so nobody takes it for empty. */
  getAgentAccess(): Record<string, AgentAccess> {
    if (!this.storedAgentAccess()) throw new Error(ACCESS_UNREADABLE)
    return this.effectiveAgentAccess()
  }

  /**
   * For the rules: access that can't be read, or was set for another target than the host
   * has now, is off.
   */
  effectiveAgentAccess(): Record<string, AgentAccess> {
    return Object.fromEntries(
      Object.entries(this.storedAgentAccess() ?? {}).map(([id, { enabled, auto, allow, target }]) => {
        const on = enabled && target === this.agentTarget(id)
        return [id, { enabled: on, auto: on && auto, allow }]
      })
    )
  }

  /**
   * undefined = there is saved access, but it can't be read now (e.g. a locked keychain).
   * It counts as off, is tried again next time and must not be overwritten.
   * Without an OS secret store access starts empty, lasts until the app quits and is never written.
   */
  private storedAgentAccess(): Record<string, StoredAgentAccess> | undefined {
    if (this.agentAccess) return this.agentAccess
    const raw: unknown = this.data.agentAccess
    // Anything else was not written by the app.
    if (typeof raw !== 'string' || !raw.startsWith('enc:')) return (this.agentAccess = {})
    try {
      return (this.agentAccess = storedAgentAccessMap.parse(JSON.parse(decrypt(raw) ?? '')))
    } catch {
      console.error('Could not read agent access, all hosts are off for agents.')
      return this.secretsEncrypted ? undefined : (this.agentAccess = {})
    }
  }

  setAgentAccess(hostId: string, access: AgentAccess): AgentAccess {
    if (!this.getHost(hostId)) throw new Error('This host has been deleted.')
    this.saveWithAccess({}, { ...this.accessAfter(this.data.hosts), ...this.boundAccess(hostId, access) })
    return this.effectiveAgentAccess()[hostId]!
  }

  /** The host as saving `input` now would leave it, and where it would lead. Only `id` = as it is. */
  preview(input: HostInput | { id: string }): { host: StoredHost; target: string } {
    // A host that isn't saved yet has no id.
    const id = input.id ?? 'new'
    const host = { ...this.getHost(id), ...input, id } as StoredHost
    return { host, target: this.agentTarget(id, [...this.data.hosts.filter((h) => h.id !== id), host]) }
  }

  /** Whether auto mode would be new after saving `input`: off now, or on for another target or other secrets. */
  startsAuto(input: HostInput | { id: string }): boolean {
    const { id, password, privateKey, passphrase }: Partial<HostInput> = input
    if (!id || !this.effectiveAgentAccess()[id]?.auto) return true
    if ([password, privateKey, passphrase].some((s) => s !== undefined)) return true
    return this.agentTarget(id) !== this.preview(input).target
  }

  private boundAccess(hostId: string, access: AgentAccess, hosts = this.data.hosts): Record<string, StoredAgentAccess> {
    const auto = access.enabled && access.auto
    return { [hostId]: { ...access, auto, target: this.agentTarget(hostId, hosts) } }
  }

  /** All access once `hosts` are saved: off for good, with its rules kept, where the target is or becomes another. */
  private accessAfter(hosts: StoredHost[]): Record<string, StoredAgentAccess> {
    const stored = this.storedAgentAccess()
    if (!stored) throw new Error(ACCESS_UNREADABLE)
    return Object.fromEntries(
      Object.entries(stored).map(([id, entry]) => {
        const same = entry.target === this.agentTarget(id) && entry.target === this.agentTarget(id, hosts)
        return [id, { ...entry, enabled: entry.enabled && same, auto: entry.auto && same }]
      })
    )
  }

  /** One write for both. Access is left alone if it's undefined or the same as before. */
  private saveWithAccess(change: Partial<DataFile>, access: Record<string, StoredAgentAccess> | undefined): void {
    const json = JSON.stringify(access)
    const write = access && this.secretsEncrypted && json !== JSON.stringify(this.agentAccess)
    this.save(write ? { ...change, agentAccess: encrypt(json) } : change)
    if (access) this.agentAccess = access
  }

  // --- known hosts (TOFU) ---

  getKnownHost(key: string): string | undefined {
    return this.data.knownHosts[key]
  }

  setKnownHost(key: string, fingerprint: string): void {
    this.save({ knownHosts: { ...this.data.knownHosts, [key]: fingerprint } })
  }

  // --- snippets ---

  getSnippets(): Snippet[] {
    return this.data.snippets
  }

  saveSnippet(input: Omit<Snippet, 'id'> & { id?: string | undefined }): Snippet {
    const snippet: Snippet = { ...input, id: input.id ?? randomUUID() }
    const { snippets } = this.data
    const exists = snippets.some((s) => s.id === snippet.id)
    this.save({ snippets: exists ? snippets.map((s) => (s.id === snippet.id ? snippet : s)) : [...snippets, snippet] })
    return snippet
  }

  deleteSnippet(id: string): void {
    this.save({ snippets: this.data.snippets.filter((s) => s.id !== id) })
  }

  // --- history ---

  getHistory(): HistoryEntry[] {
    return this.data.history
  }

  addHistory(entry: Omit<HistoryEntry, 'id'>): string {
    const id = randomUUID()
    this.save({ history: [{ ...entry, id }, ...this.data.history].slice(0, MAX_HISTORY) })
    return id
  }

  endHistory(id: string): void {
    const entry = this.data.history.find((e) => e.id === id)
    if (!entry || entry.endedAt) return
    const ended = { ...entry, endedAt: Date.now() }
    this.save({ history: this.data.history.map((e) => (e === entry ? ended : e)) })
  }

  deleteHistory(id: string): void {
    this.save({ history: this.data.history.filter((e) => e.id !== id) })
  }

  clearHistory(): void {
    this.save({ history: [] })
  }

  // --- command history ---

  getCommands(): Record<string, CommandEntry[]> {
    return this.data.commands
  }

  /** Moves a repeated command to the top instead of storing it twice. */
  addCommand(hostId: string, command: string): void {
    const list = [
      { command, at: Date.now() },
      ...(this.data.commands[hostId] ?? []).filter((c) => c.command !== command)
    ]
    this.save({ commands: { ...this.data.commands, [hostId]: list.slice(0, MAX_COMMANDS) } })
  }

  deleteCommand(hostId: string, command: string): void {
    const list = (this.data.commands[hostId] ?? []).filter((c) => c.command !== command)
    this.save({ commands: { ...this.data.commands, [hostId]: list } })
  }

  clearCommands(hostId: string): void {
    const { [hostId]: _cleared, ...commands } = this.data.commands
    this.save({ commands })
  }

  // --- settings / window ---

  getSettings(): Settings {
    return this.data.settings
  }

  saveSettings(patch: Partial<Settings>): Settings {
    this.save({ settings: { ...this.data.settings, ...patch } })
    return this.data.settings
  }

  getWindowState(): DataFile['window'] {
    return this.data.window
  }

  setWindowState(state: NonNullable<DataFile['window']>): void {
    this.save({ window: state })
  }
}

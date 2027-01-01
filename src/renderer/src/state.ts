import { computed, reactive } from 'vue'
import type {
  AgentAccess,
  CommandEntry,
  CustomIcon,
  GroupsUpdate,
  HistoryEntry,
  Host,
  HostInput,
  PromptRequest,
  SessionStatus,
  SessionStatusEvent,
  Settings,
  Snippet,
  ThemeDef,
  Transfer,
  UpdateStatus
} from '../../shared/types'
import { api } from './api'
import { imageFileToIcon } from './hostIcons'
import { builtInThemes, resolveTheme } from './themes'

export type TabKind = 'ssh' | 'sftp'

export interface Tab {
  id: string
  kind: TabKind
  hostId: string
  title: string
  color: string
  status: SessionStatus
  message?: string | undefined
  code?: 'hostkey' | 'auth' | undefined
  /**
   * Terminal tabs only: the split panes, each its own SSH session keyed by the pane's id
   * (the tab's own id is never a session). The tab's status fields are unused; see `panes`.
   */
  panes?: Tab[]
  layout?: PaneNode
  /** Id of the pane that has keyboard focus. */
  focus?: string
}

export type SplitDir = 'row' | 'column'
export type PaneNode =
  { type: 'pane'; id: string } | { type: 'split'; id: string; dir: SplitDir; children: PaneNode[]; sizes: number[] }

/** A pane's or a split's place in the tab, as fractions (0–1) of the terminal area. */
export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export type View = 'hosts' | 'snippets' | 'history' | 'themes' | 'settings'

export type HostDraft = HostInput & { hasPassword: boolean; hasKey: boolean; hasPassphrase: boolean }
export type SnippetDraft = Omit<Snippet, 'id'> & { id?: string }

// Claude orange first, then the host palette.
export const snippetColors = ['#d97757', '#3d8bfd', '#3fcf8e', '#f5b84a', '#f05d6c', '#a78bfa', '#2dd4bf', '#8b93a7']

export const hostColors = ['#3d8bfd', '#3fcf8e', '#f5b84a', '#f05d6c', '#a78bfa', '#2dd4bf', '#ff8a4c', '#8b93a7']

const initialView = 'hosts' as View
const initialPanelTab = 'snippets' as 'snippets' | 'history'
// Commands typed in terminal sessions, per host id, newest first.
const commands: Record<string, CommandEntry[]> = {}

export const state = reactive({
  ready: false,
  secretsEncrypted: true,
  hosts: [] as Host[],
  groups: [] as string[],
  // Images added to the host icon gallery.
  customIcons: [] as CustomIcon[],
  snippets: [] as Snippet[],
  history: [] as HistoryEntry[],
  settings: {} as Settings,
  customThemes: [] as ThemeDef[],
  tabs: [] as Tab[],
  // The fixed "SFTP" tab next to "Hosts": picks a host inside the tab instead of
  // opening a new one. Created on first use.
  sftpTab: null as Tab | null,
  transfers: [] as Transfer[],
  active: 'home',
  lastSessionTab: null as string | null,
  view: initialView,
  editingHost: null as HostDraft | null,
  editingSnippet: null as SnippetDraft | null,
  commands,
  // Side panel in terminal tabs: open by default, Snippets first.
  sidePanel: true,
  sidePanelTab: initialPanelTab,
  // Bumped to put keyboard focus back into the active terminal.
  termFocus: 0,
  searchFocus: 0,
  update: null as UpdateStatus | null,
  // Questions from connections in progress (host keys, 2FA), oldest first.
  prompts: [] as PromptRequest[]
})

export const allThemes = computed(() => [...builtInThemes, ...state.customThemes])
export const currentTheme = computed(() =>
  resolveTheme(allThemes.value.find((t) => t.id === state.settings.themeId) ?? builtInThemes[0]!)
)

export async function loadData(): Promise<void> {
  const data = await api.getData()
  state.hosts = data.hosts
  state.groups = data.groups
  state.customIcons = data.icons
  state.snippets = data.snippets
  state.history = data.history
  state.settings = data.settings
  state.customThemes = data.themes
  state.commands = data.commands
  state.secretsEncrypted = data.secretsEncrypted
  state.update = await api.getUpdateStatus()
  state.ready = true
}

api.onUpdateStatus((status) => (state.update = status))

export async function checkForUpdates(): Promise<void> {
  state.update = await api.checkForUpdates()
}

api.onThemesChanged(() => {
  void api.listThemes().then((themes) => (state.customThemes = themes))
})

export const SFTP_TAB = 'sftp'

/** Finds a session by id: the SFTP tab, an SFTP tab or a terminal pane. */
function findTab(id: string): Tab | undefined {
  if (id === SFTP_TAB) return state.sftpTab ?? undefined
  for (const t of state.tabs) {
    if (t.panes) {
      const pane = t.panes.find((p) => p.id === id)
      if (pane) return pane
    } else if (t.id === id) return t
  }
}

/** The tab that holds a pane. */
function ownerOf(paneId: string): Tab | undefined {
  return state.tabs.find((t) => t.panes?.some((p) => p.id === paneId))
}

/** Every open session: SFTP tabs and terminal panes. */
export function sessions(): Tab[] {
  return state.tabs.flatMap((t) => t.panes ?? [t])
}

/** The session behind a tab: its focused pane, or the tab itself. */
export function focusedSession(tab: Tab): Tab {
  return tab.panes?.find((p) => p.id === tab.focus) ?? tab.panes?.[0] ?? tab
}

function applyStatus(tabId: string, event: SessionStatusEvent): Tab | undefined {
  const tab = findTab(tabId)
  if (!tab) return
  tab.status = event.status
  tab.message = event.message
  tab.code = event.code
  return tab
}

api.onSshStatus((tabId, event) => {
  if (!applyStatus(tabId, event)) return
  if (event.status === 'connected' || event.status === 'error') void refreshHistory()
})

api.onSftpStatus((tabId, event) => void applyStatus(tabId, event))

api.onSftpTransfer((transfer) => {
  if (!findTab(transfer.tabId)) return
  const idx = state.transfers.findIndex((t) => t.id === transfer.id)
  if (idx >= 0) state.transfers[idx] = transfer
  else state.transfers.push(transfer)
})

api.onPrompt((request) => state.prompts.push(request))
api.onPromptHide((id) => (state.prompts = state.prompts.filter((p) => p.id !== id)))

export function answerPrompt(id: string, answers: string[] | null): void {
  state.prompts = state.prompts.filter((p) => p.id !== id)
  api.answerPrompt(id, answers)
  state.termFocus++
}

export async function refreshHistory(): Promise<void> {
  state.history = await api.getHistory()
}

// --- tabs ---

/** Activates a tab; given a pane id, activates its tab and focuses the pane. */
export function activate(id: string): void {
  const owner = ownerOf(id)
  if (owner) {
    owner.focus = id
    id = owner.id
  }
  state.active = id
  if (state.tabs.find((t) => t.id === id)?.kind === 'ssh') state.lastSessionTab = id
}

/** "+" / new-tab shortcut: back to the hosts list with the search box focused. */
export function newConnection(): void {
  activate('home')
  state.view = 'hosts'
  state.searchFocus++
}

export function openHost(host: Host, kind: TabKind = 'ssh'): void {
  const same = state.tabs.filter((t) => t.hostId === host.id && t.kind === kind).length
  const label = (host.label || host.hostname) + (kind === 'sftp' ? ' (SFTP)' : '')
  const tab: Tab = {
    id: crypto.randomUUID(),
    kind,
    hostId: host.id,
    title: same ? `${label} (${same + 1})` : label,
    color: host.color,
    status: 'connecting'
  }
  if (kind === 'ssh') {
    const pane = newPane(tab)
    Object.assign(tab, { panes: [pane], layout: { type: 'pane', id: pane.id }, focus: pane.id })
  }
  state.tabs.push(tab)
  activate(tab.id)
}

/** Closes a tab, or, given a pane id, that pane (and its tab with the last pane). */
export function closeTab(id: string): void {
  if (id === SFTP_TAB) {
    disconnectSftpTab()
    return
  }
  const owner = ownerOf(id)
  if (owner && owner.panes!.length > 1) {
    closePane(owner, id)
    return
  }
  if (owner) id = owner.id
  const idx = state.tabs.findIndex((t) => t.id === id)
  if (idx < 0) return
  if (state.tabs[idx]!.kind === 'sftp') {
    api.sftpClose(id)
    state.transfers = state.transfers.filter((t) => t.tabId !== id)
  } else {
    for (const pane of state.tabs[idx]!.panes ?? []) api.sshClose(pane.id)
  }
  state.tabs.splice(idx, 1)
  if (state.lastSessionTab === id) state.lastSessionTab = state.tabs.findLast((t) => t.kind === 'ssh')?.id ?? null
  if (state.active === id) activate(state.tabs[Math.min(idx, state.tabs.length - 1)]?.id ?? 'home')
}

/** ⌘W: closes the focused pane of a terminal tab, or the whole active tab. */
export function closeActive(): void {
  if (state.active === 'home') return
  const tab = state.tabs.find((t) => t.id === state.active)
  closeTab(tab ? focusedSession(tab).id : state.active)
}

// --- split panes ---

function newPane(tab: Tab): Tab {
  const { id: _id, panes: _p, layout: _l, focus: _f, message: _m, code: _c, ...rest } = tab
  return { ...rest, id: crypto.randomUUID(), status: 'connecting' }
}

function findParent(node: PaneNode, id: string): Extract<PaneNode, { type: 'split' }> | undefined {
  if (node.type !== 'split') return
  if (node.children.some((c) => c.id === id)) return node
  for (const c of node.children) {
    const found = findParent(c, id)
    if (found) return found
  }
}

/** Splits the focused pane of the active tab; the new pane connects to the same host. */
export function splitActive(dir: SplitDir): void {
  const tab = state.tabs.find((t) => t.id === state.active)
  if (!tab?.panes || !tab.layout) return
  const from = focusedSession(tab)
  const pane = newPane(from)
  const leaf: PaneNode = { type: 'pane', id: pane.id }
  const parent = findParent(tab.layout, from.id)
  if (parent && parent.dir === dir) {
    // Same direction: share the pane's space with the new one instead of nesting.
    const i = parent.children.findIndex((c) => c.id === from.id)
    const half = parent.sizes[i]! / 2
    parent.children.splice(i + 1, 0, leaf)
    parent.sizes.splice(i, 1, half, half)
  } else {
    const split: PaneNode = {
      type: 'split',
      id: crypto.randomUUID(),
      dir,
      children: [{ type: 'pane', id: from.id }, leaf],
      sizes: [0.5, 0.5]
    }
    if (!parent) tab.layout = split
    else parent.children[parent.children.findIndex((c) => c.id === from.id)] = split
  }
  tab.panes.push(pane)
  tab.focus = pane.id
}

function closePane(tab: Tab, id: string): void {
  api.sshClose(id)
  const panes = tab.panes!
  const parent = findParent(tab.layout!, id)!
  const i = parent.children.findIndex((c) => c.id === id)
  // The freed space goes to the neighbour that takes the pane's place in focus.
  const next = i > 0 ? i - 1 : 1
  parent.sizes[next]! += parent.sizes[i]!
  parent.children.splice(i, 1)
  parent.sizes.splice(i, 1)
  if (parent.children.length === 1) {
    const only = parent.children[0]!
    const grand = findParent(tab.layout!, parent.id)
    if (!grand) tab.layout = only
    else grand.children[grand.children.findIndex((c) => c.id === parent.id)] = only
  }
  panes.splice(
    panes.findIndex((p) => p.id === id),
    1
  )
  if (tab.focus === id) {
    // Focus the nearest pane of the neighbouring subtree.
    let node: PaneNode | undefined = parent.children[Math.max(0, i - 1)]
    while (node?.type === 'split') node = node.children[node.children.length - 1]
    tab.focus = node?.id ?? panes[0]!.id
  }
}

/** Where each pane and split sits in the tab. */
export function layoutRects(
  node: PaneNode,
  rect: Rect = { x: 0, y: 0, w: 1, h: 1 },
  out = new Map<string, Rect>()
): Map<string, Rect> {
  out.set(node.id, rect)
  if (node.type === 'split') {
    let offset = 0
    node.children.forEach((child, i) => {
      const size = node.sizes[i]!
      const r =
        node.dir === 'row'
          ? { x: rect.x + offset * rect.w, y: rect.y, w: size * rect.w, h: rect.h }
          : { x: rect.x, y: rect.y + offset * rect.h, w: rect.w, h: size * rect.h }
      layoutRects(child, r, out)
      offset += size
    })
  }
  return out
}

export type PaneDir = 'left' | 'right' | 'up' | 'down'

/** Moves focus to the nearest pane in a direction (⌘⌥ + arrow). */
export function focusPane(dir: PaneDir): void {
  const tab = state.tabs.find((t) => t.id === state.active)
  if (!tab?.panes || !tab.layout || tab.panes.length < 2) return
  const rects = layoutRects(tab.layout)
  const cur = rects.get(focusedSession(tab).id)!
  const eps = 1e-6
  let best: { id: string; score: number } | undefined
  for (const pane of tab.panes) {
    const r = rects.get(pane.id)!
    const horizontal = dir === 'left' || dir === 'right'
    const gap =
      dir === 'right'
        ? r.x - (cur.x + cur.w)
        : dir === 'left'
          ? cur.x - (r.x + r.w)
          : dir === 'down'
            ? r.y - (cur.y + cur.h)
            : cur.y - (r.y + r.h)
    if (gap < -eps) continue
    // Must line up on the other axis.
    const overlap = horizontal
      ? Math.min(r.y + r.h, cur.y + cur.h) - Math.max(r.y, cur.y)
      : Math.min(r.x + r.w, cur.x + cur.w) - Math.max(r.x, cur.x)
    if (overlap <= eps) continue
    const score = gap * 10 - overlap
    if (!best || score < best.score) best = { id: pane.id, score }
  }
  if (best) tab.focus = best.id
}

export function cycleTab(dir: 1 | -1): void {
  const ids = ['home', ...(state.sftpTab ? [SFTP_TAB] : []), ...state.tabs.map((t) => t.id)]
  const idx = ids.indexOf(state.active)
  activate(ids[(idx + dir + ids.length) % ids.length] ?? 'home')
}

export function openSftpTab(): void {
  state.sftpTab ??= { id: SFTP_TAB, kind: 'sftp', hostId: '', title: 'SFTP', color: '', status: 'disconnected' }
  activate(SFTP_TAB)
}

export function connectSftpTab(host: Host): void {
  const tab = state.sftpTab
  if (!tab) return
  if (tab.hostId) disconnectSftpTab()
  Object.assign(tab, { hostId: host.id, color: host.color, status: 'connecting', message: undefined, code: undefined })
}

/** Back to the host picker. */
export function disconnectSftpTab(): void {
  const tab = state.sftpTab
  if (!tab?.hostId) return
  api.sftpClose(SFTP_TAB)
  state.transfers = state.transfers.filter((t) => t.tabId !== SFTP_TAB)
  Object.assign(tab, { hostId: '', color: '', status: 'disconnected', message: undefined, code: undefined })
}

// --- hosts ---

export function newHostDraft(partial: Partial<HostInput> = {}): HostDraft {
  return {
    label: '',
    group: '',
    hostname: '',
    port: 22,
    username: '',
    auth: 'password',
    color: hostColors[state.hosts.length % hostColors.length]!,
    icon: '',
    autoReconnect: true,
    jumpHostId: '',
    hasPassword: false,
    hasKey: false,
    hasPassphrase: false,
    ...partial
  }
}

export function editHost(host: Host): void {
  const { createdAt: _c, lastConnectedAt: _l, ...rest } = host
  state.editingHost = { ...rest }
}

export async function saveHost(input: HostInput, access?: AgentAccess): Promise<Host> {
  const host = await api.saveHost(input, access)
  const idx = state.hosts.findIndex((h) => h.id === host.id)
  if (idx >= 0) state.hosts[idx] = host
  else state.hosts.push(host)
  // Update the color of open tabs for this host
  for (const t of state.tabs) {
    if (t.hostId === host.id) t.color = host.color
    for (const p of t.panes ?? []) if (p.hostId === host.id) p.color = host.color
  }
  const group = host.group.trim()
  if (group && !state.groups.includes(group)) state.groups.push(group)
  return host
}

export async function addCustomIcon(file: File): Promise<CustomIcon> {
  const icon = await api.addIcon(await imageFileToIcon(file))
  state.customIcons.push(icon)
  return icon
}

export async function removeCustomIcon(id: string): Promise<void> {
  await api.removeIcon(id)
  state.customIcons = state.customIcons.filter((i) => i.id !== id)
  for (const h of state.hosts) if (h.icon === `custom:${id}`) h.icon = ''
}

export async function deleteHost(host: Host): Promise<void> {
  if (!confirm(`Delete host "${host.label || host.hostname}"? Its saved password and key will be removed too.`)) return
  await api.deleteHost(host.id)
  state.hosts = state.hosts
    .filter((h) => h.id !== host.id)
    .map((h) => (h.jumpHostId === host.id ? { ...h, jumpHostId: '' } : h))
}

// --- host groups ('' = Unassigned) ---

function applyGroups(update: GroupsUpdate): void {
  for (const host of update.hosts) {
    const idx = state.hosts.findIndex((h) => h.id === host.id)
    if (idx >= 0) state.hosts[idx] = host
  }
  state.groups = update.groups
}

function setCollapsed(groups: string[]): void {
  void saveSettings({ collapsedGroups: [...new Set(groups)] })
}

export async function moveHostsToGroup(ids: string[], group: string): Promise<void> {
  applyGroups(await api.setHostGroup(ids, group))
}

export async function addGroup(name: string): Promise<void> {
  if (name.trim()) applyGroups(await api.addGroup(name))
}

export function toggleGroup(group: string): void {
  const collapsed = state.settings.collapsedGroups
  setCollapsed(collapsed.includes(group) ? collapsed.filter((g) => g !== group) : [...collapsed, group])
}

/** Renaming onto an existing group's name merges the two. */
export async function renameGroup(from: string, to: string): Promise<void> {
  const name = to.trim()
  if (!name || name === from) return
  applyGroups(await api.renameGroup(from, name))
  const collapsed = state.settings.collapsedGroups
  if (collapsed.includes(from)) setCollapsed([...collapsed.filter((g) => g !== from), name])
}

/** Removes the group only; its hosts become Unassigned. */
export async function removeGroup(group: string): Promise<void> {
  const count = state.hosts.filter((h) => h.group.trim() === group).length
  const note = !count
    ? ''
    : count === 1
      ? ' Its 1 host moves to Unassigned.'
      : ` Its ${count} hosts move to Unassigned.`
  if (!confirm(`Remove group "${group}"?${note}`)) return
  applyGroups(await api.removeGroup(group))
  setCollapsed(state.settings.collapsedGroups.filter((g) => g !== group))
}

// --- snippets ---

export async function saveSnippet(draft: SnippetDraft): Promise<void> {
  const saved = await api.saveSnippet(draft)
  const idx = state.snippets.findIndex((s) => s.id === saved.id)
  if (idx >= 0) state.snippets[idx] = saved
  else state.snippets.push(saved)
}

export async function deleteSnippet(snippet: Snippet): Promise<void> {
  if (!confirm(`Delete snippet "${snippet.name}"?`)) return
  await api.deleteSnippet(snippet.id)
  state.snippets = state.snippets.filter((s) => s.id !== snippet.id)
}

export function runSnippet(snippet: Snippet, tabId = state.lastSessionTab): void {
  const tab = tabId ? state.tabs.find((t) => t.id === tabId) : undefined
  if (tab) tabId = focusedSession(tab).id
  if (!tabId) return
  const command = snippet.command.replace(/\r?\n/g, '\r')
  api.sshWrite(tabId, command + (snippet.autoRun ? '\r' : ''))
  activate(tabId)
  state.termFocus++
}

// --- command history ---

export function recordCommand(hostId: string, command: string): void {
  const rest = (state.commands[hostId] ?? []).filter((c) => c.command !== command)
  state.commands[hostId] = [{ command, at: Date.now() }, ...rest].slice(0, 500)
  api.addCommand(hostId, command)
}

/** Pastes a command from history into the terminal; with run = true also presses Enter. */
export function useCommand(tabId: string, hostId: string, command: string, run: boolean): void {
  api.sshWrite(tabId, command + (run ? '\r' : ''))
  if (run) recordCommand(hostId, command)
  state.termFocus++
}

export function deleteCommand(hostId: string, command: string): void {
  state.commands[hostId] = (state.commands[hostId] ?? []).filter((c) => c.command !== command)
  api.deleteCommand(hostId, command)
}

export function clearCommands(hostId: string): void {
  if (!confirm('Clear the command history for this host?')) return
  delete state.commands[hostId]
  api.clearCommands(hostId)
}

// --- settings ---

export async function saveSettings(patch: Partial<Settings>): Promise<void> {
  Object.assign(state.settings, patch)
  state.settings = await api.saveSettings(patch)
}

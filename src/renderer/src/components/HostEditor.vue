<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { AgentAccess, AuthMethod, Host, HostInput } from '../../../shared/types'
import { api } from '../api'
import { errorMessage } from '../files'
import { iconPresets, resolveHostIcon } from '../hostIcons'
import { addCustomIcon, hostColors, openHost, removeCustomIcon, saveHost, state, type HostDraft } from '../state'
import AgentAccessFields from './AgentAccessFields.vue'
import HostIcon from './HostIcon.vue'
import Icon from './Icon.vue'

const props = defineProps<{ draft: HostDraft }>()

const form = reactive({ ...props.draft })
// Secrets: '' in the field = keep the stored value, unless the user clicks "remove".
const secrets = reactive({ password: '', privateKey: '', passphrase: '' })
const cleared = reactive({ password: false, privateKey: false, passphrase: false })
const error = ref('')
const saving = ref(false)

const isNew = computed(() => !form.id)
const access = ref<AgentAccess>()
const accessError = ref('')
let original: AgentAccess | undefined
let targetEdited = false
const accessReset = ref(false)

function resetAccess(): void {
  if (!access.value?.enabled) return
  access.value.enabled = false
  accessReset.value = true
}

// Consent applies only to the target visible when the switch was turned on.
// Watch each edit, including another change after an explicit opt-in.
watch(
  [
    () => form.hostname,
    () => form.port,
    () => form.username,
    () => form.auth,
    () => form.jumpHostId,
    () => secretValue('password'),
    () => secretValue('privateKey'),
    () => secretValue('passphrase')
  ],
  () => {
    if (isNew.value) return
    targetEdited = true
    resetAccess()
  },
  { flush: 'sync' }
)

async function loadAccess(): Promise<void> {
  accessError.value = ''
  try {
    if (form.id) original = (await api.getAgentAccess())[form.id]
    access.value = original ? structuredClone(original) : { enabled: false, allow: [] }
    if (targetEdited) resetAccess()
  } catch (e) {
    accessError.value = errorMessage(e)
  }
}
onMounted(loadAccess)

// A group typed via "+ New group" only exists once the host is saved into it.
const groups = computed(() =>
  [...new Set([...state.groups, form.group.trim()].filter(Boolean))].sort((a, b) => a.localeCompare(b))
)
const newGroup = ref<string | null>(null)
const newGroupInput = ref<HTMLInputElement>()

function startNewGroup(): void {
  newGroup.value = ''
  void nextTick(() => newGroupInput.value?.focus())
}

function commitNewGroup(): void {
  const name = newGroup.value?.trim()
  newGroup.value = null
  if (name) form.group = name
}
// --- icon gallery ---

const iconFile = ref<HTMLInputElement>()
const autoLabel = computed(() => {
  const icon = resolveHostIcon({ ...form, icon: '' }, [])
  return icon.kind === 'preset' ? icon.preset.label : 'Initials'
})
// Previews in the gallery use this host's name and color, with a fixed icon.
function withIcon(icon: string): typeof form {
  return { ...form, icon }
}

async function onIconFile(): Promise<void> {
  const file = iconFile.value?.files?.[0]
  if (iconFile.value) iconFile.value.value = ''
  if (!file) return
  try {
    const icon = await addCustomIcon(file)
    form.icon = `custom:${icon.id}`
  } catch (e) {
    error.value = errorMessage(e)
  }
}

async function removeIcon(id: string): Promise<void> {
  if (!confirm('Remove this icon from the gallery? Hosts using it go back to the automatic icon.')) return
  await removeCustomIcon(id)
  if (form.icon === `custom:${id}`) form.icon = ''
}

// Any other saved host can be the jump host (loops are reported when connecting).
const jumpHosts = computed(() =>
  state.hosts
    .filter((h) => h.id !== form.id)
    .sort((a, b) => (a.label || a.hostname).localeCompare(b.label || b.hostname))
)

const authOptions: { value: AuthMethod; label: string }[] = [
  { value: 'password', label: 'Password' },
  { value: 'key', label: 'SSH key' },
  { value: 'agent', label: 'SSH agent' }
]

function secretValue(key: keyof typeof secrets): string | null | undefined {
  if (secrets[key]) return secrets[key]
  return cleared[key] ? null : undefined
}

function clearSecret(key: keyof typeof secrets): void {
  secrets[key] = ''
  cleared[key] = true
}

async function loadKey(): Promise<void> {
  try {
    const content = await api.readKeyFile()
    if (content) {
      secrets.privateKey = content
      cleared.privateKey = false
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

function accessSaveError(e: unknown): string {
  const message = errorMessage(e)
  return message.includes('Unlock the system keychain')
    ? 'Unlock the system keychain and reopen the editor to review your saved commands.'
    : message
}

async function saveWithAccess(input: HostInput, draft: AgentAccess): Promise<Host> {
  // On retry the host may already be saved and access may already be off.
  const current = input.id ? (await api.getAgentAccess())[input.id] : undefined
  // The store binds access to the SSH route, but a secret change alone keeps the same route.
  const changingSecret =
    input.password !== undefined || input.privateKey !== undefined || input.passphrase !== undefined
  const revoke = targetEdited
    ? (current?.enabled ?? (original?.enabled || changingSecret))
    : original?.enabled && !draft.enabled
  const enable = draft.enabled && (targetEdited || JSON.stringify(draft) !== JSON.stringify(original))

  if (enable && !original && current?.allow.length) {
    // The keychain may have been locked when the editor opened.
    throw new Error('Saved commands are available again. Reopen this host to review them before enabling access.')
  }
  if (enable && original && current?.enabled && !targetEdited) {
    // Preserve "Always allow" additions for this target only.
    draft.allow.push(...current.allow.slice(original.allow.length))
    if (draft.allow.length > 200) throw new Error('New approvals filled the allowlist. Remove a command before saving.')
  }

  if (revoke && input.id) {
    try {
      await api.setAgentAccess(input.id, { enabled: false, allow: current?.allow ?? original?.allow ?? [] })
    } catch (e) {
      throw new Error('Host unchanged. Could not disable agent access. ' + accessSaveError(e), { cause: e })
    }
  }

  let host: Host
  try {
    host = await saveHost(input)
  } catch (e) {
    const status = revoke || current?.enabled === false ? 'Agent access is off. ' : ''
    throw new Error('Could not save host. ' + status + errorMessage(e), { cause: e })
  }

  form.id = host.id
  if (enable) {
    try {
      await api.setAgentAccess(host.id, draft)
    } catch (e) {
      const status = revoke || current?.enabled === false ? 'Agent access is off.' : 'Agent access was not updated.'
      throw new Error('Host saved. ' + status + ' ' + accessSaveError(e), { cause: e })
    }
  }
  return host
}

async function submit(connect: boolean): Promise<void> {
  if (saving.value) return
  error.value = ''
  if (!form.hostname.trim()) return void (error.value = 'Enter a host address.')
  if (!form.username.trim()) return void (error.value = 'Enter a username.')
  if (form.auth === 'key' && !secrets.privateKey && (!form.hasKey || cleared.privateKey))
    return void (error.value = 'Paste or load a private key.')

  if (!access.value) return void (error.value = 'Load agent access before saving this host.')
  const draft = {
    enabled: access.value.enabled,
    allow: access.value.enabled ? access.value.allow.map((entry) => ({ ...entry })) : []
  }
  if (draft.allow.some((entry) => !entry.command.trim())) {
    error.value = 'Enter a command or remove the empty entry.'
    return
  }
  const input: HostInput = {
    id: form.id,
    label: form.label.trim(),
    group: form.group.trim(),
    hostname: form.hostname.trim(),
    port: Number(form.port) || 22,
    username: form.username.trim(),
    auth: form.auth,
    color: form.color,
    icon: form.icon,
    autoReconnect: form.autoReconnect,
    jumpHostId: form.jumpHostId,
    password: secretValue('password'),
    privateKey: secretValue('privateKey'),
    passphrase: secretValue('passphrase')
  }
  saving.value = true
  try {
    const host = await saveWithAccess(input, draft)
    state.editingHost = null
    if (connect) openHost(host)
  } catch (e) {
    if (targetEdited) resetAccess()
    error.value = errorMessage(e)
  } finally {
    saving.value = false
  }
}

function close(): void {
  if (!saving.value) state.editingHost = null
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') close()
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="drawer-backdrop" @mousedown.self="close">
    <aside class="drawer">
      <header class="drawer-header">
        <HostIcon :host="form" :size="32" />
        <h2>{{ isNew ? 'New host' : 'Edit host' }}</h2>
        <button class="icon-btn" title="Close (Esc)" @click="close"><Icon name="x" /></button>
      </header>

      <form class="drawer-body" :inert="saving" @submit.prevent="submit(false)">
        <section class="form-section">
          <h3>Address</h3>
          <div class="field-row">
            <label class="field grow">
              <span>Host / IP</span>
              <input
                v-model="form.hostname"
                placeholder="192.168.1.10 or vm.example.com"
                autofocus
                spellcheck="false"
              />
            </label>
            <label class="field port">
              <span>Port</span>
              <input v-model.number="form.port" type="number" min="1" max="65535" />
            </label>
          </div>
          <label class="field">
            <span>Label</span>
            <input v-model="form.label" :placeholder="form.hostname || 'e.g. My VM'" />
          </label>
          <div class="field">
            <span>Group</span>
            <div class="chip-row">
              <button type="button" class="chip" :class="{ selected: !form.group.trim() }" @click="form.group = ''">
                Unassigned
              </button>
              <button
                v-for="g in groups"
                :key="g"
                type="button"
                class="chip"
                :class="{ selected: form.group.trim() === g }"
                @click="form.group = g"
              >
                <Icon name="folder" :size="12" /> {{ g }}
              </button>
              <input
                v-if="newGroup !== null"
                ref="newGroupInput"
                v-model="newGroup"
                class="chip chip-input"
                placeholder="Group name"
                spellcheck="false"
                @keydown.enter.prevent="commitNewGroup"
                @keydown.esc.stop="newGroup = null"
                @blur="commitNewGroup"
              />
              <button v-else type="button" class="chip add" @click="startNewGroup">
                <Icon name="plus" :size="12" /> New group
              </button>
            </div>
          </div>
          <div class="field">
            <span>Icon</span>
            <div class="icon-gallery">
              <button
                type="button"
                class="icon-tile auto"
                :class="{ selected: !form.icon }"
                :title="`Auto: picked from the username and name (now: ${autoLabel})`"
                @click="form.icon = ''"
              >
                <HostIcon :host="withIcon('')" :size="30" />
                <span>Auto</span>
              </button>
            </div>
            <div class="icon-gallery">
              <button
                v-for="p in iconPresets.symbols"
                :key="p.id"
                type="button"
                class="icon-tile"
                :class="{ selected: form.icon === p.id }"
                :title="p.label"
                @click="form.icon = p.id"
              >
                <HostIcon :host="withIcon(p.id)" :size="30" />
              </button>
            </div>
            <div class="icon-gallery">
              <button
                v-for="p in iconPresets.logos"
                :key="p.id"
                type="button"
                class="icon-tile"
                :class="{ selected: form.icon === p.id }"
                :title="p.label"
                @click="form.icon = p.id"
              >
                <HostIcon :host="withIcon(p.id)" :size="30" />
              </button>
            </div>
            <div class="icon-gallery">
              <span v-for="c in state.customIcons" :key="c.id" class="icon-tile-wrap">
                <button
                  type="button"
                  class="icon-tile"
                  :class="{ selected: form.icon === `custom:${c.id}` }"
                  title="Your icon"
                  @click="form.icon = `custom:${c.id}`"
                >
                  <HostIcon :host="withIcon(`custom:${c.id}`)" :size="30" />
                </button>
                <button type="button" class="icon-tile-remove" title="Remove from gallery" @click="removeIcon(c.id)">
                  <Icon name="x" :size="10" />
                </button>
              </span>
              <button
                type="button"
                class="icon-tile add"
                title="Add your own image (PNG, JPG, SVG…)"
                @click="iconFile?.click()"
              >
                <Icon name="plus" :size="14" />
              </button>
              <input ref="iconFile" type="file" accept="image/*" hidden @change="onIconFile" />
            </div>
          </div>
          <div class="field">
            <span>Color</span>
            <div class="color-row">
              <button
                v-for="c in hostColors"
                :key="c"
                type="button"
                class="color-swatch"
                :class="{ selected: form.color === c }"
                :style="{ background: c }"
                @click="form.color = c"
              />
            </div>
          </div>
        </section>

        <section class="form-section">
          <h3>Authentication</h3>
          <label class="field">
            <span>Username</span>
            <input v-model="form.username" placeholder="root" spellcheck="false" />
          </label>
          <div class="segmented">
            <button
              v-for="o in authOptions"
              :key="o.value"
              type="button"
              :class="{ active: form.auth === o.value }"
              @click="form.auth = o.value"
            >
              {{ o.label }}
            </button>
          </div>

          <label v-if="form.auth !== 'agent'" class="field">
            <span>
              {{ form.auth === 'key' ? 'Password (optional, for keyboard-interactive)' : 'Password' }}
              <button
                v-if="form.hasPassword && !cleared.password"
                type="button"
                class="link"
                @click="clearSecret('password')"
              >
                remove saved
              </button>
            </span>
            <input
              v-model="secrets.password"
              type="password"
              autocomplete="new-password"
              :placeholder="form.hasPassword && !cleared.password ? '•••••••• saved, type to change' : ''"
            />
          </label>

          <template v-if="form.auth === 'key'">
            <label class="field">
              <span>
                Private key
                <button
                  v-if="form.hasKey && !cleared.privateKey"
                  type="button"
                  class="link"
                  @click="clearSecret('privateKey')"
                >
                  remove saved
                </button>
              </span>
              <textarea
                v-model="secrets.privateKey"
                class="mono"
                rows="5"
                spellcheck="false"
                :placeholder="
                  form.hasKey && !cleared.privateKey
                    ? 'Key saved, paste a new one to change it'
                    : '-----BEGIN OPENSSH PRIVATE KEY-----'
                "
              />
            </label>
            <button type="button" class="btn subtle" @click="loadKey">
              <Icon name="upload" :size="15" /> Load from file (~/.ssh)
            </button>
            <label class="field">
              <span>
                Key passphrase
                <button
                  v-if="form.hasPassphrase && !cleared.passphrase"
                  type="button"
                  class="link"
                  @click="clearSecret('passphrase')"
                >
                  remove
                </button>
              </span>
              <input
                v-model="secrets.passphrase"
                type="password"
                autocomplete="new-password"
                :placeholder="form.hasPassphrase && !cleared.passphrase ? '•••••••• saved' : 'if the key is encrypted'"
              />
            </label>
          </template>

          <p v-if="form.auth === 'agent'" class="hint">
            Uses your running SSH agent (ssh-agent / 1Password / OpenSSH Agent on Windows). No keys are stored in the
            app.
          </p>
          <p v-if="state.secretsEncrypted" class="hint">
            <Icon name="shield" :size="13" />Passwords and keys are encrypted with the OS secret store (Keychain / DPAPI
            / libsecret).
          </p>
          <p v-else class="hint warn">
            <Icon name="shield" :size="13" />No OS secret store found (e.g. no keyring on Linux). Passwords and keys are
            kept only until Nyassha quits and are never written to disk.
          </p>
        </section>

        <section class="form-section">
          <h3>Connection</h3>
          <label class="field">
            <span>Jump host</span>
            <select v-model="form.jumpHostId">
              <option value="">None, connect directly</option>
              <option v-for="h in jumpHosts" :key="h.id" :value="h.id">
                {{ h.label || h.hostname }} ({{ h.username }}@{{ h.hostname }}:{{ h.port }})
              </option>
            </select>
          </label>
          <p class="hint">
            Like ProxyJump: connects to the jump host first and opens a tunnel from there. Use it for servers behind a
            bastion.
          </p>
          <label class="toggle">
            <input v-model="form.autoReconnect" type="checkbox" />
            <span class="toggle-ui" />
            <span>Automatically reconnect when the connection drops</span>
          </label>
        </section>

        <AgentAccessFields v-if="access" v-model="access" />
        <p v-else-if="accessError" class="form-error">
          Could not load agent access. {{ accessError }}
          <button type="button" class="link" @click="loadAccess">Retry</button>
        </p>
        <p v-else class="hint">Loading agent access…</p>
      </form>
      <p v-if="accessReset && !access?.enabled" class="hint warn access-notice" role="status">
        <Icon name="shield" :size="13" />Connection details changed. Agent access will be off when you save. Check the
        target before turning it back on.
      </p>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>

      <footer class="drawer-footer">
        <button class="btn" type="button" @click="close">Cancel</button>
        <span class="spacer" />
        <button class="btn" type="button" :disabled="saving" @click="submit(false)">Save</button>
        <button class="btn primary" type="button" :disabled="saving" @click="submit(true)">
          <Icon name="play" :size="14" /> Save & connect
        </button>
      </footer>
    </aside>
  </div>
</template>

<style scoped>
.access-notice {
  margin: 0;
  padding: 10px 18px;
  border-top: 1px solid var(--border);
}
</style>

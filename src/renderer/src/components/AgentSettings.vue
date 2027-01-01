<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { AgentLogEntry, AgentStatus } from '../../../shared/types'
import { agentText } from '../agentText'
import { api } from '../api'
import { errorMessage, formatDate } from '../files'
import Icon from './Icon.vue'

const status = ref<AgentStatus>()
const statusError = ref('')
const loading = ref(false)
const copied = ref(false)
const entries = ref<AgentLogEntry[]>([])
const logError = ref('')
const loadingLog = ref(true)
const windows = api.platform === 'win32'
let copyTimer: number | undefined

function quote(arg: string): string {
  if (/^[\w./=-]+$/.test(arg)) return arg
  // PowerShell and POSIX shells escape single quotes differently.
  return "'" + (windows ? arg.replaceAll("'", "''") : arg.replaceAll("'", "'\"'\"'")) + "'"
}

const command = computed(() => {
  const mcp = status.value?.mcp
  if (!mcp) return ''
  const env = Object.entries(mcp.env).flatMap(([key, value]) => ['-e', quote(key + '=' + value)])
  return ['claude mcp add --scope user nyassha', ...env, '--', quote(mcp.command), ...mcp.args.map(quote)].join(' ')
})

function copyCommand(): void {
  api.clipboardWrite(command.value)
  copied.value = true
  window.clearTimeout(copyTimer)
  copyTimer = window.setTimeout(() => (copied.value = false), 1800)
}

async function refresh(): Promise<void> {
  loading.value = true
  statusError.value = ''
  copied.value = false
  try {
    status.value = await api.getAgentStatus()
  } catch (e) {
    status.value = undefined
    statusError.value = errorMessage(e)
  } finally {
    loading.value = false
  }
}

const stopLog = api.onAgentLog((entry) => {
  const index = entries.value.findIndex((item) => item.id === entry.id)
  if (index >= 0) entries.value[index] = entry
  else {
    entries.value.unshift(entry)
    if (entries.value.length > 500) entries.value.pop()
  }
})

onMounted(async () => {
  void refresh()
  try {
    const snapshot = await api.getAgentLog()
    // A live completion can arrive before the list containing its older, running entry.
    const live = new Set(entries.value.map((entry) => entry.id))
    entries.value = [...entries.value, ...snapshot.filter((entry) => !live.has(entry.id))].slice(0, 500)
  } catch (e) {
    logError.value = errorMessage(e)
  } finally {
    loadingLog.value = false
  }
})
onBeforeUnmount(() => {
  stopLog()
  window.clearTimeout(copyTimer)
})
</script>

<template>
  <div class="settings-section agent-settings">
    <div class="update-row">
      <h3>Agent mode</h3>
      <button class="btn small" :disabled="loading" @click="refresh"><Icon name="refresh" :size="14" />Refresh</button>
    </div>
    <div v-if="status" class="agent-status">
      <span class="status-dot" :class="status.listening ? 'connected' : 'error'" />
      {{ status.listening ? 'Listening for local agents' : 'Not listening' }}
    </div>
    <p v-else-if="loading" class="hint">Checking agent status…</p>
    <p v-if="statusError || status?.error" class="form-error">{{ statusError || status?.error }}</p>
    <p class="hint">Enable agent access in each host’s settings. Keep Nyassha running while your agent is connected.</p>
    <template v-if="command">
      <div class="update-row">
        <strong>Connect Claude Code via MCP{{ windows ? ' (PowerShell)' : '' }}</strong>
        <button class="btn small" @click="copyCommand">
          <Icon :name="copied ? 'check' : 'copy'" :size="14" />{{ copied ? 'Copied' : 'Copy command' }}
        </button>
      </div>
      <pre class="agent-code">{{ command }}</pre>
    </template>
    <p v-else-if="status?.mcp === null" class="hint warn">
      MCP is unavailable in this build. Use an installed version of Nyassha instead of an AppImage or portable
      executable.
    </p>

    <strong>Agent activity</strong>
    <p v-if="logError" class="form-error">Could not load activity. {{ logError }}</p>
    <p v-else-if="!entries.length" class="hint">{{ loadingLog ? 'Loading activity…' : 'No agent requests yet.' }}</p>
    <div v-if="entries.length" class="agent-log" tabindex="0" aria-label="Agent activity">
      <article v-for="entry in entries" :key="entry.id">
        <div class="agent-status">
          <span class="badge">{{ entry.decision }}</span>
          <strong>{{ agentText(entry.host || entry.hostId).slice(1, -1) }}</strong>
          <span class="spacer" />
          <time class="hint">{{ formatDate(entry.at) }}</time>
        </div>
        <code>{{ agentText(entry.command) }}</code>
        <p class="hint">
          PTY {{ entry.pty ? 'on' : 'off' }} · {{ entry.stdin ? 'stdin sent' : 'no stdin' }}
          <span v-if="entry.exitCode !== null"> · Exit {{ entry.exitCode }}</span>
          <span v-else-if="!entry.error && (entry.decision === 'approved' || entry.decision === 'allowed')">
            · No exit code yet</span
          >
        </p>
        <p v-if="entry.error" class="hint warn">{{ agentText(entry.error).slice(1, -1) }}</p>
      </article>
    </div>
  </div>
</template>

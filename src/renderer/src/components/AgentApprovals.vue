<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AgentApproval } from '../../../shared/types'
import { agentText } from '../agentText'
import { api } from '../api'
import { errorMessage } from '../files'
import { state } from '../state'
import Icon from './Icon.vue'

const pending = ref<AgentApproval[]>([])
const current = computed(() => pending.value[0])
const dialog = ref<HTMLDialogElement>()
const saving = ref(false)
const answered = ref('')
const error = ref('')
const busy = computed(() => saving.value || answered.value === current.value?.id)

// Subscribe before fetching. A close in flight must win over the startup snapshot.
let closed: Set<string> | undefined = new Set()
function enqueue(request: AgentApproval): void {
  if (!closed?.has(request.id) && !pending.value.some((item) => item.id === request.id)) pending.value.push(request)
}
const stopOpen = api.onAgentApproval(enqueue)
const stopClose = api.onAgentApprovalClosed((id) => {
  closed?.add(id)
  pending.value = pending.value.filter((item) => item.id !== id)
})

onMounted(async () => {
  try {
    for (const request of await api.getAgentApprovals()) enqueue(request)
  } catch (e) {
    console.error('Could not load pending agent requests:', e)
  } finally {
    closed = undefined
  }
})
onBeforeUnmount(() => {
  stopOpen()
  stopClose()
})

watch(
  dialog,
  (el) => {
    error.value = ''
    el?.showModal()
  },
  { flush: 'post' }
)

function answer(request: AgentApproval, allow: boolean): void {
  if (current.value?.id !== request.id || answered.value === request.id) return
  answered.value = request.id
  api.answerAgentApproval(request.id, allow)
}

async function remember(request: AgentApproval): Promise<void> {
  if (busy.value || request.command.includes('{hash}')) return
  saving.value = true
  error.value = ''
  try {
    const { hostId, command, pty, stdin } = request
    const access = (await api.getAgentAccess())[hostId]
    if (current.value?.id !== request.id || Date.now() >= request.expiresAt) return
    const host = state.hosts.find((h) => h.id === hostId)
    if (!access?.enabled || !host || request.target !== `${host.username}@${host.hostname}:${host.port}`) {
      error.value = 'The host or its permissions changed. Ask the agent to try again.'
      return
    }
    const exists = access.allow.some((item) => item.command === command && item.pty === pty && item.stdin === stdin)
    if (!exists) {
      if (access.allow.length >= 200) {
        error.value = 'The list is full. Remove a command in the host settings first.'
        return
      }
      await api.setAgentAccess(hostId, { ...access, allow: [...access.allow, { command, pty, stdin }] })
    }
    answer(request, true)
  } catch (e) {
    if (current.value?.id === request.id) error.value = 'Could not save this command. ' + errorMessage(e)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <dialog
    v-if="current"
    :key="current.id"
    ref="dialog"
    class="modal agent-approval"
    aria-labelledby="agent-title"
    @keydown.stop
    @keydown.enter.prevent
    @cancel.prevent="!busy && answer(current, false)"
  >
    <header class="drawer-header">
      <Icon name="shield" />
      <h2 id="agent-title">Allow this agent command?</h2>
      <span class="hint">Expires at {{ new Date(current.expiresAt).toLocaleTimeString() }}</span>
      <span class="badge">{{ pending.length }} pending</span>
    </header>
    <div class="modal-body" tabindex="0" autofocus>
      <div class="field">
        <span>Host</span>
        <strong>{{ agentText(current.host).slice(1, -1) }}</strong>
      </div>
      <div class="field">
        <span>Target</span>
        <code>{{ agentText(current.target).slice(1, -1) }}</code>
      </div>
      <div class="field">
        <span>Command</span>
        <pre class="agent-code">{{ agentText(current.command) }}</pre>
      </div>
      <div>PTY · {{ current.pty ? 'On' : 'Off' }}</div>
      <div class="field">
        <span>stdin</span>
        <pre class="agent-code">{{ agentText(current.stdin) }}</pre>
      </div>
      <p v-if="current.command.includes('{hash}')" class="hint warn">
        A literal {hash} would become a pattern in the allowlist. You can only allow this command once.
      </p>
      <p v-else class="hint warn">
        Always allow lets any local agent run this command with the same PTY and stdin without asking. Agents can read
        saved stdin. Never save passwords.
      </p>
    </div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <footer class="drawer-footer">
      <button class="btn" :disabled="busy" @click="answer(current, false)">Deny</button>
      <span class="spacer" />
      <button v-if="!current.command.includes('{hash}')" class="btn" :disabled="busy" @click="remember(current)">
        Always allow
      </button>
      <button class="btn primary" :disabled="busy" @click="answer(current, true)">Allow once</button>
    </footer>
  </dialog>
</template>

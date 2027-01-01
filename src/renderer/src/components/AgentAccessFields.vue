<script setup lang="ts">
import type { AgentAccess } from '../../../shared/types'
import { agentText } from '../agentText'
import { state } from '../state'
import Icon from './Icon.vue'

const access = defineModel<AgentAccess>({ required: true })
</script>

<template>
  <section class="form-section agent-access">
    <h3>Agent mode</h3>
    <label class="toggle">
      <input v-model="access.enabled" type="checkbox" @change="access.auto = false" />
      <span class="toggle-ui" />
      <span>Allow agent access to this host</span>
    </label>
    <template v-if="access.enabled">
      <p class="hint">
        Agents can see this host and request commands.
        {{ access.auto ? 'Every command runs without approval.' : 'Only the commands below run without approval.' }}
      </p>
      <label class="toggle">
        <input v-model="access.auto" type="checkbox" />
        <span class="toggle-ui" />
        <span>Auto mode: run every command without asking</span>
      </label>
      <p v-if="access.auto" class="hint warn">
        <Icon name="shield" :size="13" />Every agent and program running under your account on this computer can run any
        command on this server, also as root through sudo, and delete data irreversibly.
      </p>
      <p v-if="!state.secretsEncrypted" class="hint warn">Agent access lasts until Nyassha quits.</p>
      <div class="update-row">
        <strong>Allowed commands</strong>
        <span class="badge">{{ access.allow.length }} / 200</span>
      </div>
      <p class="hint">
        Command, PTY and stdin must match exactly. In a command, <code>{hash}</code> matches exactly 40 hexadecimal
        characters.
      </p>
      <p class="hint warn">
        <Icon name="shield" :size="13" />Agents can read every entry, including stdin. Keep passwords and other secrets
        out of this list.
      </p>
      <div v-for="(entry, index) in access.allow" :key="index" class="agent-rule">
        <div class="update-row">
          <label class="toggle">
            <input v-model="entry.pty" type="checkbox" />
            <span class="toggle-ui" />
            <span>Run in a terminal (PTY)</span>
          </label>
          <button type="button" class="icon-btn" title="Remove command" @click="access.allow.splice(index, 1)">
            <Icon name="trash" :size="15" />
          </button>
        </div>
        <label class="field">
          <span>Command</span>
          <textarea
            v-model="entry.command"
            class="mono"
            rows="2"
            maxlength="16384"
            spellcheck="false"
            placeholder="git show {hash}"
          />
        </label>
        <code v-if="entry.command" class="agent-code">{{ agentText(entry.command) }}</code>
        <label class="field">
          <span>stdin (optional) · Press Enter to include a newline</span>
          <textarea v-model="entry.stdin" class="mono" rows="2" maxlength="65536" spellcheck="false" />
        </label>
        <code v-if="entry.stdin" class="agent-code">{{ agentText(entry.stdin) }}</code>
      </div>
      <button
        type="button"
        class="btn subtle"
        :disabled="access.allow.length >= 200"
        @click="access.allow.push({ command: '', pty: false, stdin: '' })"
      >
        <Icon name="plus" :size="14" /> Add command
      </button>
    </template>
    <p v-else class="hint">Turning access off keeps the last saved list and discards unsaved command edits.</p>
  </section>
</template>

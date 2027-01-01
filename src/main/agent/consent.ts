// The question before auto mode is switched on. It is a native dialog opened by the main
// process, so neither the agent socket nor the renderer can switch it on alone.
import type { MessageBoxOptions } from 'electron'
import type { AgentAccess, HostInput } from '../../shared/types'
import type { Store } from '../store'

/**
 * Asks with `show` (true = confirmed) when saving `access` would start auto mode: it was off, or
 * the host now leads elsewhere or logs in with other secrets. Throws when the user declines.
 */
export async function confirmAuto(
  store: Store,
  host: Pick<HostInput, 'label' | 'hostname' | 'port' | 'username'> & Partial<HostInput>,
  access: AgentAccess | undefined,
  show: (question: MessageBoxOptions) => Promise<boolean>
): Promise<void> {
  if (!access?.enabled || !access.auto || !store.startsAuto(host)) return
  const computer = process.platform === 'darwin' ? 'Mac' : 'computer'
  const confirmed = await show({
    type: 'warning',
    message: `Turn on auto mode for ${host.label || host.hostname}?`,
    detail:
      `${host.username}@${host.hostname}:${host.port}\n\n` +
      `Every agent and program running under your account on this ${computer} will be able to run any command ` +
      'on this server without asking you, also as root through sudo, and to delete data irreversibly.',
    buttons: ['Cancel', 'Turn on auto mode'],
    // Enter and Esc both cancel.
    defaultId: 0,
    cancelId: 0
  })
  if (!confirmed) throw new Error('Auto mode was not confirmed.')
}

// The question before auto mode is switched on. It is a native dialog opened by the main
// process, so neither the agent socket nor the renderer can switch it on alone.
import { randomUUID } from 'node:crypto'
import type { MessageBoxOptions } from 'electron'
import type { AgentAccess, HostInput } from '../../shared/types'
import type { Store } from '../store'

/**
 * Runs `save`, which stores `access` for the input it gets: `given` (only `id` = the host as it is),
 * where a new host already has its final id, so what was checked is what is saved. Asks with `show`
 * first (true = confirmed) when that would start auto mode: it was off, or the host would lead
 * elsewhere or log in with other secrets. Throws, with nothing saved, when the user declines or
 * the host or a jump host changed while the question was open.
 */
export async function saveWithConsent<I extends HostInput | { id: string }, T>(
  store: Store,
  given: I,
  access: AgentAccess | undefined,
  show: (question: MessageBoxOptions) => Promise<boolean>,
  save: (input: I & { id: string }) => T
): Promise<T> {
  const input = { ...given, id: given.id ?? randomUUID() }
  if (!access?.enabled || !access.auto || !store.startsAuto(input)) return save(input)
  const { host, target } = store.preview(input)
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
  // The consent is for the target shown. No await from here on, so nothing can change before the save.
  if (store.preview(input).target !== target)
    throw new Error('The host or its jump host changed while you were asked. Check the target and try again.')
  return save(input)
}

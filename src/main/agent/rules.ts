import type { AgentCommand } from '../../shared/types'

const HASH = '{hash}'

/** The whole command must match; only `{hash}` is special and stands for exactly 40 hex characters. */
export function matchesCommand(pattern: string, command: string): boolean {
  const literals = pattern.split(HASH).map((part) => part.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&'))
  return new RegExp(`^${literals.join('[0-9a-fA-F]{40}')}$`).test(command)
}

export function isAllowed(allow: AgentCommand[], cmd: AgentCommand): boolean {
  return allow.some((a) => a.pty === cmd.pty && a.stdin === cmd.stdin && matchesCommand(a.command, cmd.command))
}

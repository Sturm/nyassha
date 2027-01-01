// Agent mode rules. Every request from the agent socket goes through here; the
// bridge on the other side is not trusted to check anything.
import { randomUUID } from 'node:crypto'
import type { AgentApproval, AgentDecision, AgentLogEntry } from '../../shared/types'
import { hostLabel } from '../connection'
import type { AgentRequest, AgentRunParams } from '../schemas'
import type { Store, StoredHost } from '../store'
import { ConnectError, execOnHost, type ExecResult } from './exec'
import type { AgentLog } from './log'
import { isAllowed } from './rules'

const APPROVAL_TIMEOUT_MS = 120_000
// Keeps a runaway agent from flooding the user with questions.
const MAX_ACTIVE = 8

const REFUSED: Record<Exclude<AgentDecision, 'allowed' | 'auto' | 'approved'>, string> = {
  denied: 'The user denied this command.',
  timeout: 'Denied: the user did not answer in time.',
  canceled: 'Canceled.',
  blocked: 'Agents have no access to this host. The user can switch it on in Nyassha; see list_hosts.'
}

export interface AgentEvents {
  approval(approval: AgentApproval): void
  approvalClosed(id: string): void
  log(entry: AgentLogEntry): void
}

export class AgentService {
  private pending = new Map<string, { approval: AgentApproval; settle: (decision: AgentDecision) => void }>()
  private active = 0

  constructor(
    private store: Store,
    private log: AgentLog,
    private events: AgentEvents,
    private approvalTimeoutMs = APPROVAL_TIMEOUT_MS
  ) {}

  handle(request: AgentRequest, signal: AbortSignal): Promise<unknown> {
    return request.method === 'list_hosts' ? Promise.resolve(this.listHosts()) : this.run(request.params, signal)
  }

  approvals(): AgentApproval[] {
    return [...this.pending.values()].map((p) => p.approval)
  }

  answer(id: string, allow: boolean): void {
    this.pending.get(id)?.settle(allow ? 'approved' : 'denied')
  }

  private enabledHost(id: string): StoredHost | undefined {
    return this.store.effectiveAgentAccess()[id]?.enabled ? this.store.getHost(id) : undefined
  }

  private listHosts(): unknown {
    const access = this.store.effectiveAgentAccess()
    const hosts = this.store.getHosts().filter((h) => access[h.id]?.enabled)
    return {
      hosts: hosts.map((h) => ({
        id: h.id,
        name: hostLabel(h),
        username: h.username,
        hostname: h.hostname,
        port: h.port,
        auto: access[h.id]!.auto,
        runsWithoutAsking: access[h.id]!.allow
      }))
    }
  }

  private async run(params: AgentRunParams, signal: AbortSignal): Promise<ExecResult> {
    const { host: hostId, timeoutSeconds, ...cmd } = params
    if (this.active >= MAX_ACTIVE) throw new Error('Too many commands at once. Wait for the others to finish.')
    this.active++
    try {
      let host = this.enabledHost(hostId)
      const entry: AgentLogEntry = {
        id: randomUUID(),
        at: Date.now(),
        hostId,
        host: host ? hostLabel(host) : '',
        command: cmd.command,
        pty: cmd.pty,
        stdin: !!cmd.stdin,
        decision: 'blocked',
        exitCode: null
      }
      if (host) {
        const target = this.store.agentTarget(hostId)
        const { allow, auto } = this.store.effectiveAgentAccess()[hostId]!
        if (isAllowed(allow, cmd)) entry.decision = 'allowed'
        else if (auto) entry.decision = 'auto'
        else entry.decision = await this.askUser(host, cmd, signal)
        // While the question was open, the host may have been switched off or deleted, or it or a
        // jump host may now lead elsewhere. The user approved the command for the old target only.
        host = this.enabledHost(hostId)
        if (entry.decision === 'approved' && (!host || this.store.agentTarget(hostId) !== target))
          entry.decision = 'blocked'
      }
      if (entry.decision !== 'allowed' && entry.decision !== 'auto' && entry.decision !== 'approved') {
        entry.error = REFUSED[entry.decision]
        this.record(entry)
        throw new Error(entry.error)
      }
      // Throws if the log can't be written: no command runs without a trace.
      this.record(entry)
      return await this.exec(host!, cmd, timeoutSeconds, signal, entry)
    } finally {
      this.active--
    }
  }

  private async exec(
    host: StoredHost,
    cmd: Omit<AgentRunParams, 'host' | 'timeoutSeconds'>,
    timeoutSeconds: number,
    signal: AbortSignal,
    entry: AgentLogEntry
  ): Promise<ExecResult> {
    let end: Pick<AgentLogEntry, 'exitCode' | 'error'> = { exitCode: null }
    try {
      const result = await execOnHost(this.store, host, cmd, timeoutSeconds * 1000, signal)
      end = { exitCode: result.exitCode, error: result.error ?? (result.signal && `Ended by SIG${result.signal}`) }
      return result
    } catch (err) {
      end.error = err instanceof ConnectError ? err.detail : err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      try {
        this.record({ ...entry, ...end })
      } catch (err) {
        // The command already ran, so its result matters more.
        console.error('Could not write the agent log:', err)
      }
    }
  }

  private record(entry: AgentLogEntry): void {
    this.log.write(entry)
    this.events.log(entry)
  }

  private askUser(
    host: StoredHost,
    cmd: Omit<AgentRunParams, 'host' | 'timeoutSeconds'>,
    signal: AbortSignal
  ): Promise<AgentDecision> {
    if (signal.aborted) return Promise.resolve('canceled')
    const now = Date.now()
    const approval: AgentApproval = {
      ...cmd,
      id: randomUUID(),
      hostId: host.id,
      host: hostLabel(host),
      target: `${host.username}@${host.hostname}:${host.port}`,
      requestedAt: now,
      expiresAt: now + this.approvalTimeoutMs
    }
    return new Promise((resolve) => {
      const settle = (decision: AgentDecision): void => {
        if (!this.pending.delete(approval.id)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.events.approvalClosed(approval.id)
        // Timers pause while the computer sleeps, so a late answer can come before the timeout.
        resolve(decision === 'approved' && Date.now() > approval.expiresAt ? 'timeout' : decision)
      }
      const onAbort = (): void => settle('canceled')
      const timer = setTimeout(() => settle('timeout'), this.approvalTimeoutMs)
      signal.addEventListener('abort', onAbort)
      this.pending.set(approval.id, { approval, settle })
      this.events.approval(approval)
    })
  }
}

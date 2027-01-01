// Runtime validation for everything that crosses the IPC boundary from the
// renderer, and for theme files read from disk. TypeScript types alone are not
// enforced at runtime, so a compromised renderer could send anything.
import { z } from 'zod'
import type { AgentAccess, HostInput, Settings, Snippet, ThemeDef, ThemeTerminal, ThemeUi } from '../shared/types'

export const id = z.string().min(1).max(128)
const text = (max: number): z.ZodString => z.string().max(max)
// undefined = keep, null = remove, string = set. Plain optional (not exactOptional):
// the host editor sends `password: undefined` for "keep", and IPC preserves the key.
const secret = (max: number): z.ZodOptional<z.ZodNullable<z.ZodString>> => text(max).nullable().optional()

export const hostInput: z.ZodType<HostInput> = z.strictObject({
  id: id.optional(),
  label: text(200),
  group: text(200),
  hostname: z.string().trim().min(1).max(255),
  port: z.int().min(1).max(65535),
  username: text(255),
  auth: z.enum(['password', 'key', 'agent']),
  color: text(64),
  icon: text(200),
  autoReconnect: z.boolean(),
  jumpHostId: z.string().max(128),
  password: secret(4096),
  privateKey: secret(64 * 1024),
  passphrase: secret(4096)
})

export const snippetInput: z.ZodType<Omit<Snippet, 'id'> & { id?: string }> = z.strictObject({
  id: id.exactOptional(),
  name: text(200),
  command: text(64 * 1024),
  autoRun: z.boolean(),
  color: text(64)
})

export const settingsPatch: z.ZodType<Partial<Settings>> = z.strictObject({
  themeId: text(200).exactOptional(),
  fontFamily: text(500).exactOptional(),
  fontSize: z.number().min(6).max(72).exactOptional(),
  lineHeight: z.number().min(0.8).max(3).exactOptional(),
  cursorStyle: z.enum(['block', 'bar', 'underline']).exactOptional(),
  cursorBlink: z.boolean().exactOptional(),
  scrollback: z.number().min(0).max(1_000_000).exactOptional(),
  copyOnSelect: z.boolean().exactOptional(),
  keepAliveInterval: z.number().min(0).max(3600).exactOptional(),
  autoUpdate: z.boolean().exactOptional(),
  collapsedGroups: z.array(text(200)).max(1000).exactOptional()
})

// Control and invisible characters could make a command look different from what
// it does, so agents can't send them and the allowlist can't contain them.
const visible = (max: number): z.ZodString =>
  text(max).regex(/^(?:[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|[\n\r\t])*$/u, 'contains control or invisible characters')
const agentCommand = {
  command: visible(16 * 1024).refine((c) => !!c.trim() && !c.includes('\r'), 'is empty or contains a carriage return'),
  pty: z.boolean(),
  stdin: visible(64 * 1024)
}

const access = {
  enabled: z.boolean(),
  auto: z.boolean(),
  allow: z.array(z.strictObject(agentCommand)).max(200)
}
export const agentAccess: z.ZodType<AgentAccess> = z.strictObject(access)

// As saved: with the target it was set for. Entries from before `target` or `auto` existed have it off.
const storedAgentAccess = z.strictObject({
  ...access,
  auto: access.auto.default(false),
  target: z.string().exactOptional()
})
export type StoredAgentAccess = z.output<typeof storedAgentAccess>
export const storedAgentAccessMap = z.record(z.string(), storedAgentAccess)

// Requests from the MCP bridge, or from anything else that can open the agent socket.
export const agentRequest = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('list_hosts') }),
  z.strictObject({
    method: z.literal('run_command'),
    params: z.strictObject({
      host: id,
      command: agentCommand.command,
      pty: agentCommand.pty.default(false),
      stdin: agentCommand.stdin.default(''),
      timeoutSeconds: z.int().min(1).max(3600).default(120)
    })
  })
])
export type AgentRequest = z.output<typeof agentRequest>
export type AgentRunParams = Extract<AgentRequest, { method: 'run_command' }>['params']

// Unknown keys are dropped; every value must be a string (it becomes a CSS variable / xterm color).
function colors<K extends string>(keys: readonly K[]): z.ZodType<Partial<Record<K, string>>> {
  return z
    .object(Object.fromEntries(keys.map((k) => [k, text(200).exactOptional()])))
    .catch({}) as unknown as z.ZodType<Partial<Record<K, string>>>
}

const uiKeys = [
  'bg',
  'sidebar',
  'tabbar',
  'surface',
  'surface2',
  'border',
  'text',
  'textMuted',
  'textFaint',
  'accent',
  'accentText',
  'accentSoft',
  'danger',
  'success',
  'warning',
  'radius',
  'fontUi'
] as const satisfies readonly (keyof ThemeUi)[]

const terminalKeys = [
  'background',
  'foreground',
  'cursor',
  'cursorAccent',
  'selectionBackground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite'
] as const satisfies readonly (keyof ThemeTerminal)[]

export const themeUi = colors(uiKeys)
export const themeTerminal = colors(terminalKeys)

export const themeInput: z.ZodType<Pick<ThemeDef, 'id' | 'name' | 'type' | 'ui' | 'terminal'>> = z.object({
  id: text(200),
  name: text(200),
  type: z.enum(['dark', 'light']),
  ui: themeUi,
  terminal: themeTerminal
})

export const tabId = id
// Custom icons are resized to 128×128 PNG in the renderer before saving.
export const iconData = z
  .string()
  .max(400_000)
  .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/)
export const termSize = z.int().min(1).max(10_000)
export const cssColor = text(64)
export const fileSide = z.enum(['local', 'remote'])
export const fsPath = z.string().min(1).max(4096)
export const fsPaths = z.array(fsPath).min(1).max(10_000)
export const promptAnswers = z.array(z.string().max(4096)).max(32).nullable()

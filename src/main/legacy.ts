// The app was called harussh before it became Nyassha. Installs from that time
// keep their data folder and the OS secret store entry (Keychain / libsecret),
// both named after the old app name: moving either would lose saved hosts,
// passwords and keys.
import type { App } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export const LEGACY_APP_NAME = 'harussh'
export const DATA_FILE = 'nyassha-data.json'
export const LEGACY_DATA_FILE = 'harussh-data.json'

/** The data file in `dir`: the current one, else one written before the rename. */
export function dataFile(dir: string): string {
  const current = join(dir, DATA_FILE)
  const legacy = join(dir, LEGACY_DATA_FILE)
  return !existsSync(current) && existsSync(legacy) ? legacy : current
}

/** The data folder from before the rename, when it has data and the current folder has none. */
export function legacyUserData(appData: string, userData: string, legacyName = LEGACY_APP_NAME): string | null {
  if (existsSync(join(userData, DATA_FILE)) || existsSync(join(userData, LEGACY_DATA_FILE))) return null
  const dir = join(appData, legacyName)
  return existsSync(join(dir, LEGACY_DATA_FILE)) ? dir : null
}

/**
 * Before `ready`: on an install from before the rename, keep its data folder
 * and its app name. The app name picks the Keychain / libsecret entry that
 * encrypts saved secrets, and Electron reads it once before `ready`; set the
 * current name back after `ready` with `app.setName`.
 */
export function keepLegacyStorage(app: App, legacyName = LEGACY_APP_NAME): boolean {
  const dir = legacyUserData(app.getPath('appData'), app.getPath('userData'), legacyName)
  if (!dir) return false
  app.setName(legacyName)
  app.setPath('userData', dir)
  return true
}

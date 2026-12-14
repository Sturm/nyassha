import type { NyasshaApi } from '../../shared/types'

declare global {
  interface Window {
    api: NyasshaApi
  }
}

export {}

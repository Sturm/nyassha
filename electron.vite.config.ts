import { defineConfig } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  main: {
    build: {
      rolldownOptions: {
        input: { index: 'src/main/index.ts', 'mcp-bridge': 'src/main/agent/bridge.ts' }
      }
    }
  },
  preload: {},
  renderer: {
    plugins: [vue()]
  }
})

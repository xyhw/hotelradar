import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

const workspaceRoot = fileURLToPath(new URL('..', import.meta.url))

export default defineConfig({
  define: {
    __HOTELRADAR_DESKTOP__: JSON.stringify(process.env.TAURI_ENV_PLATFORM === 'windows'),
  },
  plugins: [vue()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    fs: {
      allow: [workspaceRoot],
    },
    // 本地开发：允许通过 IP/域名访问，避免 Host 校验导致空白或拒绝
    allowedHosts: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true
      }
    }
  },
})

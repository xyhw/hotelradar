import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

const workspaceRoot = fileURLToPath(new URL('..', import.meta.url))

// 桌面客户端固定指向云端 API（可通过构建时环境变量覆盖，例如内网/测试环境）。
// 目标定位：桌面软件是“云端 H5 的本地集成客户端”，不再允许用户随意改地址。
const CLOUD_API = process.env.HR_CLOUD_API || 'http://113.44.133.77:3000'

export default defineConfig({
  define: {
    __HOTELRADAR_DESKTOP__: JSON.stringify(process.env.TAURI_ENV_PLATFORM === 'windows'),
    __HR_CLOUD_API__: JSON.stringify(CLOUD_API),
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
        target: CLOUD_API,
        changeOrigin: true
      }
    }
  },
})

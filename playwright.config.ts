/**
 * Playwright 浏览器测试配置。
 *
 * 启动独立的 Vite 测试服务。浏览器通道默认使用 Chrome，可通过 PW_CHANNEL 覆盖。
 */

import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './e2e',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    channel: process.env.PW_CHANNEL || 'chrome',
  },
  webServer: {
    command: 'pnpm exec vite --host 127.0.0.1 --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: false,
  },
})

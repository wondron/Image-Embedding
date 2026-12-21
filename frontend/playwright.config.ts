import { defineConfig } from '@playwright/test'
import { APP_ORIGIN, signedInState } from './e2e/auth'

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  workers: 2,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: 'list',
  outputDir: './test-results',
  use: {
    baseURL: APP_ORIGIN,
    // 页面要登录才进得去：各个 spec 默认以内置管理员登录着。测登录页的 spec 自己换成没登录的状态（e2e/auth.ts）
    storageState: signedInState(),
    channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL || 'chrome',
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1',
    url: APP_ORIGIN,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
})

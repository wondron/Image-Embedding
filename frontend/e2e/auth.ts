/** 和 playwright.config.ts 的 baseURL 同一个来源。 */
export const APP_ORIGIN = 'http://127.0.0.1:5173'
/** 登录写在 localStorage 的这个键里（src/entities/account/model.ts 的 SESSION_KEY）。 */
export const SESSION_KEY = 'food-atlas-session'
/** 账户表的键（同一个文件的 ACCOUNTS_KEY）。 */
export const ACCOUNTS_KEY = 'food-atlas-accounts'

export interface BrowserState {
  cookies: []
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>
}

/**
 * 以内置管理员登录着的浏览器状态。各个 spec 默认用它（playwright.config.ts），打开页面就在工作台里。
 * 存储里没有账户表时，内置管理员就是出厂状态（纪元 0），所以只要预置这一份登录。
 */
export function signedInState(now = Date.now()): BrowserState {
  const session = { accountId: 'builtin-admin', epoch: 0, issuedAt: now, expiresAt: now + 24 * 60 * 60 * 1000 }
  return { cookies: [], origins: [{ origin: APP_ORIGIN, localStorage: [{ name: SESSION_KEY, value: JSON.stringify(session) }] }] }
}

/** 没登录的浏览器状态：测登录页的 spec 用 `test.use({ storageState: SIGNED_OUT })`。 */
export const SIGNED_OUT: BrowserState = { cookies: [], origins: [] }

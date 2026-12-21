/**
 * 本地账户：登录页、登录守卫和「账号管理」用的账户与登录状态。
 *
 * 账户保存在这个浏览器里（localStorage），不经过后端：它管的是「谁能打开这个页面」，
 * 不是接口的鉴权。换一个浏览器或清掉站点数据，就只剩内置管理员和它的初始密码。
 * 这里是存储的形状和读法；规则在 policy.ts，读写在 store.ts，登录、注册等操作在 service.ts。
 */
import { asBoolean, asFiniteNumber, asInteger, asText, untrusted, untrustedList } from '../../shared/lib/parse'

/** 管理员能管理账号（「账号管理」页），成员不能；其余页面两者相同。 */
export type AccountRole = 'admin' | 'member'

/** 密码的摘要（PBKDF2-HMAC-SHA256）；`salt`、`hash` 是十六进制。 */
export interface PasswordRecord {
  algorithm: 'pbkdf2-sha256'
  iterations: number
  salt: string
  hash: string
}

export interface Account {
  id: string
  /** 登录用的账号，保留输入时的大小写；是否重名不分大小写（usernameKey）。 */
  username: string
  role: AccountRole
  /** null：内置管理员还在用初始密码，没有改过。其他账户一定有摘要。 */
  password: PasswordRecord | null
  disabled: boolean
  /** 改密码、被重置密码、被停用时加一：此前的登录全部失效。 */
  sessionEpoch: number
  /** 毫秒时间戳；内置管理员是 0。 */
  createdAt: number
  lastLoginAt: number | null
  passwordChangedAt: number | null
}

export interface AccountSettings {
  /** 登录页能不能自己注册；关掉后只有管理员能在「账号管理」里建账号。 */
  registrationOpen: boolean
}

export interface AccountDirectory {
  /** 内置管理员总在第一个。 */
  accounts: readonly Account[]
  settings: AccountSettings
}

/** 一次登录。写在 localStorage 里是「保持登录」，写在 sessionStorage 里只属于那个标签页，关掉就没有了。 */
export interface Session {
  accountId: string
  /** 签发时账户的 sessionEpoch；比账户现在的小，这次登录就不算数了。 */
  epoch: number
  issuedAt: number
  expiresAt: number
}

export const ACCOUNTS_KEY = 'food-atlas-accounts'
export const SESSION_KEY = 'food-atlas-session'
export const LOGIN_GUARD_KEY = 'food-atlas-login-guard'

export const BUILTIN_ADMIN_ID = 'builtin-admin'
export const BUILTIN_ADMIN_USERNAME = 'admin'
/** 内置管理员的初始密码；改过以后账户里存的是新密码的摘要。 */
export const BUILTIN_ADMIN_PASSWORD = '123456'

/** 读存储时接受的迭代次数上限：被改坏的数据不能让页面算上几分钟。 */
export const PASSWORD_ITERATIONS_MAX = 2_000_000

/** 账号的规范写法：NFKC 归一、去掉首尾空白（全角的「ａｄｍｉｎ」就是 admin）。 */
export function normalizeUsername(raw: string): string {
  return raw.normalize('NFKC').trim()
}

/** 判断是不是同一个账号用的键：规范写法的小写。 */
export function usernameKey(raw: string): string {
  return normalizeUsername(raw).toLowerCase()
}

export function isBuiltinAdmin(account: Pick<Account, 'id'>): boolean {
  return account.id === BUILTIN_ADMIN_ID
}

/** 内置管理员还在用初始密码。 */
export function usesInitialPassword(account: Pick<Account, 'id' | 'password'>): boolean {
  return isBuiltinAdmin(account) && account.password === null
}

/** 出厂状态的内置管理员：账号 admin，初始密码。 */
export function builtinAdmin(): Account {
  return {
    id: BUILTIN_ADMIN_ID,
    username: BUILTIN_ADMIN_USERNAME,
    role: 'admin',
    password: null,
    disabled: false,
    sessionEpoch: 0,
    createdAt: 0,
    lastLoginAt: null,
    passwordChangedAt: null,
  }
}

/** 存储里什么都没有时的账户表：只有内置管理员，可以注册。 */
export const EMPTY_DIRECTORY: AccountDirectory = { accounts: [builtinAdmin()], settings: { registrationOpen: true } }

const HEX = /^(?:[0-9a-f]{2})+$/i

function toPasswordRecord(value: unknown): PasswordRecord | null {
  const raw = untrusted<PasswordRecord>(value)
  if (!raw || raw.algorithm !== 'pbkdf2-sha256') return null
  const iterations = asInteger(raw.iterations)
  const salt = asText(raw.salt)
  const hash = asText(raw.hash)
  if (iterations === null || iterations < 1 || iterations > PASSWORD_ITERATIONS_MAX) return null
  if (!salt || !hash || !HEX.test(salt) || !HEX.test(hash)) return null
  return { algorithm: 'pbkdf2-sha256', iterations, salt, hash }
}

function toAccount(value: unknown): Account | null {
  const raw = untrusted<Account>(value)
  const id = asText(raw?.id)
  const username = asText(raw?.username)
  if (!raw || !id || !username) return null
  const builtin = id === BUILTIN_ADMIN_ID
  const password = toPasswordRecord(raw.password)
  // 只有内置管理员可以没有摘要（初始密码）；其他账户没有可用的摘要就登不上，不留
  if (!builtin && !password) return null
  const epoch = asInteger(raw.sessionEpoch)
  return {
    id,
    // 内置管理员的账号、角色和启用状态是固定的，存储里写成什么都一样
    username: builtin ? BUILTIN_ADMIN_USERNAME : normalizeUsername(username),
    role: builtin || raw.role === 'admin' ? 'admin' : 'member',
    password,
    disabled: !builtin && raw.disabled === true,
    sessionEpoch: epoch !== null && epoch >= 0 ? epoch : 0,
    createdAt: asFiniteNumber(raw.createdAt) ?? 0,
    lastLoginAt: asFiniteNumber(raw.lastLoginAt),
    passwordChangedAt: asFiniteNumber(raw.passwordChangedAt),
  }
}

/**
 * 存储里的账户表，读成可以直接用的样子：读不懂的条目丢掉，重复的 id、重名的账号只留第一个，
 * 内置管理员一定在、排第一。什么都读不出来时就是 EMPTY_DIRECTORY 的内容。
 */
export function toDirectory(value: unknown): AccountDirectory {
  const raw = untrusted<{ accounts: unknown; settings: unknown }>(value)
  const settings = untrusted<AccountSettings>(raw?.settings)
  const entries = untrustedList<Account>(raw?.accounts).map(toAccount).filter((entry): entry is Account => entry !== null)
  const admin = entries.find(isBuiltinAdmin) ?? builtinAdmin()
  const accounts: Account[] = [admin]
  const ids = new Set([admin.id])
  const names = new Set([usernameKey(admin.username)])
  for (const entry of entries) {
    const key = usernameKey(entry.username)
    if (ids.has(entry.id) || names.has(key)) continue
    ids.add(entry.id)
    names.add(key)
    accounts.push(entry)
  }
  return { accounts, settings: { registrationOpen: asBoolean(settings?.registrationOpen) ?? true } }
}

/** 存储里的登录；缺字段或类型不对时为 null。 */
export function toSession(value: unknown): Session | null {
  const raw = untrusted<Session>(value)
  const accountId = asText(raw?.accountId)
  const epoch = asInteger(raw?.epoch)
  const issuedAt = asFiniteNumber(raw?.issuedAt)
  const expiresAt = asFiniteNumber(raw?.expiresAt)
  if (!accountId || epoch === null || issuedAt === null || expiresAt === null) return null
  return { accountId, epoch, issuedAt, expiresAt }
}

/** 写进存储的账户表（toDirectory 读得回来）。 */
export function serializeDirectory(directory: AccountDirectory): string {
  return JSON.stringify({ version: 1, accounts: directory.accounts, settings: directory.settings })
}

export function findAccount(directory: AccountDirectory, id: string): Account | null {
  return directory.accounts.find(account => account.id === id) ?? null
}

/** 按账号找（不分大小写）。 */
export function findByUsername(directory: AccountDirectory, username: string): Account | null {
  const key = usernameKey(username)
  return key ? directory.accounts.find(account => usernameKey(account.username) === key) ?? null : null
}

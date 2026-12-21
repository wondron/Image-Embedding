/**
 * 登录失败的限制：同一个账号连续输错太多次，暂停它登录一会儿。
 * 记录按账号的键（usernameKey）保存在 localStorage，这个浏览器的各个标签页共用。纯函数，时间由调用方传入。
 */
import { asFiniteNumber, asInteger, asObject, untrusted } from '../../shared/lib/parse'

/** 输错这么多次后暂停登录。 */
export const LOGIN_MAX_FAILURES = 5
/** 暂停多久。 */
export const LOGIN_LOCK_MS = 60_000
/** 上一次输错过去这么久，之前的次数不再算。 */
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000
/** 最多记多少个账号（输错的账号不一定存在，不能无限记下去）。 */
const GUARD_ENTRY_LIMIT = 50

export interface LoginGuardEntry {
  failures: number
  lastFailureAt: number
  /** 暂停到什么时候；0 表示没有暂停。 */
  lockedUntil: number
}

export type LoginGuard = Readonly<Record<string, LoginGuardEntry>>

export const EMPTY_LOGIN_GUARD: LoginGuard = {}

export function toLoginGuard(value: unknown): LoginGuard {
  const raw = asObject(value)
  if (!raw) return EMPTY_LOGIN_GUARD
  const entries: Array<[string, LoginGuardEntry]> = []
  for (const [key, entry] of Object.entries(raw)) {
    const record = untrusted<LoginGuardEntry>(entry)
    const failures = asInteger(record?.failures)
    const lastFailureAt = asFiniteNumber(record?.lastFailureAt)
    const lockedUntil = asFiniteNumber(record?.lockedUntil)
    if (failures === null || failures < 0 || lastFailureAt === null || lockedUntil === null) continue
    entries.push([key, { failures, lastFailureAt, lockedUntil }])
  }
  // fromEntries 写的是对象自己的属性：键叫 __proto__ 也只是一条记录
  return Object.fromEntries(entries)
}

/** 这个账号的记录。键是用户输入的账号，可以叫 constructor、__proto__：只认对象自己的属性。 */
function entryOf(guard: LoginGuard, key: string): LoginGuardEntry | undefined {
  return Object.hasOwn(guard, key) ? guard[key] : undefined
}

/** 这条记录现在还起作用：还在暂停中，或者最近一次输错还没过期。 */
function live(entry: LoginGuardEntry | undefined, now: number): entry is LoginGuardEntry {
  return Boolean(entry && (entry.lockedUntil > now || now - entry.lastFailureAt < LOGIN_FAILURE_WINDOW_MS))
}

export interface LoginGuardStatus {
  /** 还要暂停多少毫秒；0 表示现在可以登录。 */
  lockedFor: number
  /** 暂停之前还能输错几次。 */
  remaining: number
}

export function guardStatus(guard: LoginGuard, key: string, now: number): LoginGuardStatus {
  const entry = entryOf(guard, key)
  if (!live(entry, now)) return { lockedFor: 0, remaining: LOGIN_MAX_FAILURES }
  if (entry.lockedUntil > now) return { lockedFor: entry.lockedUntil - now, remaining: 0 }
  return { lockedFor: 0, remaining: Math.max(1, LOGIN_MAX_FAILURES - entry.failures) }
}

/** 记一次输错。到了上限就开始暂停，次数清零（暂停结束后重新数）。 */
export function withFailure(guard: LoginGuard, key: string, now: number): LoginGuard {
  const entry = entryOf(guard, key)
  // 暂停期间不会再去核对密码；万一被调到，暂停照旧
  if (entry && entry.lockedUntil > now) return guard
  const failures = (live(entry, now) ? entry.failures : 0) + 1
  const next: LoginGuardEntry = failures >= LOGIN_MAX_FAILURES
    ? { failures: 0, lastFailureAt: now, lockedUntil: now + LOGIN_LOCK_MS }
    : { failures, lastFailureAt: now, lockedUntil: 0 }
  // 顺便清掉已经不起作用的记录；太多时只留最近的
  const kept = [...Object.entries(guard).filter(([name]) => name !== key), [key, next] as const]
    .filter(([, value]) => live(value, now))
    .sort(([, a], [, b]) => b.lastFailureAt - a.lastFailureAt)
    .slice(0, GUARD_ENTRY_LIMIT)
  return Object.fromEntries(kept)
}

/** 登录成功：这个账号的记录不再需要。 */
export function withoutEntry(guard: LoginGuard, key: string): LoginGuard {
  if (!Object.hasOwn(guard, key)) return guard
  return Object.fromEntries(Object.entries(guard).filter(([name]) => name !== key))
}

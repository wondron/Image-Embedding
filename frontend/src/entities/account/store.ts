/**
 * 账户表和登录状态的存放处：读写 localStorage / sessionStorage，内容变了就通知订阅者
 * （React 用 useSyncExternalStore 读它）。存储用不了时（隐私模式、站点数据被禁用）改记在内存里：
 * 登录和注册照常可用，只是刷新页面就没有了。
 */
import {
  ACCOUNTS_KEY, EMPTY_DIRECTORY, LOGIN_GUARD_KEY, SESSION_KEY, serializeDirectory, toDirectory, toSession,
  type AccountDirectory, type Session,
} from './model'
import { toLoginGuard, type LoginGuard } from './loginGuard'

/** Storage 里用到的那部分（测试里换成内存实现）。 */
export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface AccountStore {
  /** 账户表现在的内容；没变化时每次返回同一个对象。 */
  directory(): AccountDirectory
  /** 存储里的登录，原样返回：还算不算数由 resolveSession 判断。 */
  session(): Session | null
  /** 这次登录是不是「保持登录」（写在 localStorage 里）。 */
  sessionPersistent(): boolean
  /** 读、改、写账户表：`change` 拿到的是存储里最新的内容；返回同一个对象表示不改。 */
  updateDirectory(change: (current: AccountDirectory) => AccountDirectory): AccountDirectory
  /**
   * 记下这个标签页的登录。`persistent`：写成「保持登录」，这个浏览器的其他标签页也跟着登录；
   * 否则只属于这个标签页，别的标签页用着的「保持登录」不动。
   */
  startSession(session: Session, persistent: boolean): void
  /**
   * 去掉登录。'all'（退出登录）：这个标签页的和「保持登录」的都去掉，这个浏览器的各个标签页一起退出。
   * 'current'（登录不算数了）：只去掉正在用的那一份，别的标签页自己那份有效的登录不受影响。
   */
  endSession(scope?: 'all' | 'current'): void
  loginGuard(): LoginGuard
  saveLoginGuard(guard: LoginGuard): void
  /** 重新读存储（别的标签页改过之后）；内容变了才通知订阅者。 */
  refresh(): void
  /**
   * 把 `run` 里的几处改动合成一次通知：订阅者看不到改到一半的样子
   * （改密码时账户的纪元和登录的纪元要一起变，中间那一下登录是对不上的）。
   */
  batch<T>(run: () => T): T
  subscribe(listener: () => void): () => void
}

/** 别的标签页改了这些键，就该 refresh()。 */
export const ACCOUNT_STORAGE_KEYS: readonly string[] = [ACCOUNTS_KEY, SESSION_KEY]

/** 读写都不抛错的存储：读不了当作没有，写不了记在内存里。 */
function guarded(storage: KeyValueStorage | null) {
  const memory = new Map<string, string>()
  return {
    get(key: string): string | null {
      const kept = memory.get(key)
      if (kept !== undefined) return kept
      try { return storage?.getItem(key) ?? null } catch { return null }
    },
    set(key: string, value: string): void {
      try {
        if (!storage) throw new Error('没有可用的存储')
        storage.setItem(key, value)
        memory.delete(key)
      } catch {
        memory.set(key, value)
      }
    },
    remove(key: string): void {
      memory.delete(key)
      try { storage?.removeItem(key) } catch { /* 读的时候同样读不到 */ }
    },
  }
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return null
  try { return JSON.parse(raw) } catch { return null }
}

export function createAccountStore(storages: { local: KeyValueStorage | null; session: KeyValueStorage | null }): AccountStore {
  const local = guarded(storages.local)
  const tab = guarded(storages.session)
  const listeners = new Set<() => void>()
  let directoryRaw: string | null = null
  let directory: AccountDirectory = EMPTY_DIRECTORY
  let sessionRaw: string | null = null
  let session: Session | null = null
  let persistent = false

  /** 重新读存储；和上次读到的不一样时返回 true。 */
  function read(): boolean {
    let changed = false
    const nextDirectoryRaw = local.get(ACCOUNTS_KEY)
    if (nextDirectoryRaw !== directoryRaw) {
      directoryRaw = nextDirectoryRaw
      directory = nextDirectoryRaw === null ? EMPTY_DIRECTORY : toDirectory(parseJson(nextDirectoryRaw))
      changed = true
    }
    // 这个标签页自己的登录优先；没有时用「保持登录」的那一份
    const tabRaw = tab.get(SESSION_KEY)
    const nextSessionRaw = tabRaw ?? local.get(SESSION_KEY)
    const nextPersistent = tabRaw === null && nextSessionRaw !== null
    if (nextSessionRaw !== sessionRaw || nextPersistent !== persistent) {
      sessionRaw = nextSessionRaw
      session = toSession(parseJson(nextSessionRaw))
      persistent = nextPersistent
      changed = true
    }
    return changed
  }
  let batching = 0
  let unpublished = false
  const publish = () => {
    if (batching > 0) unpublished = true
    else listeners.forEach(listener => listener())
  }
  read()

  return {
    directory: () => directory,
    session: () => session,
    sessionPersistent: () => persistent,
    updateDirectory(change) {
      const changedElsewhere = read()
      const next = change(directory)
      if (next !== directory) {
        const raw = serializeDirectory(next)
        local.set(ACCOUNTS_KEY, raw)
        directoryRaw = raw
        // 读回来的样子：和之后任何一次从存储读到的完全一致
        directory = toDirectory(parseJson(raw))
        publish()
      } else if (changedElsewhere) {
        publish()
      }
      return directory
    },
    startSession(next, keep) {
      const raw = JSON.stringify(next)
      // 直接覆盖，不先删再写：共用「保持登录」的标签页不会有一下子读到「没登录」
      if (keep) {
        local.set(SESSION_KEY, raw)
        // 这个标签页自己的那份优先于「保持登录」，留着会把新的挡住
        tab.remove(SESSION_KEY)
      } else {
        tab.set(SESSION_KEY, raw)
      }
      read()
      publish()
    },
    endSession(scope = 'all') {
      const changedElsewhere = read()
      if (scope === 'all' || !persistent) tab.remove(SESSION_KEY)
      if (scope === 'all' || persistent) local.remove(SESSION_KEY)
      const changed = read()
      if (changedElsewhere || changed) publish()
    },
    loginGuard: () => toLoginGuard(parseJson(local.get(LOGIN_GUARD_KEY))),
    saveLoginGuard(guard) {
      if (Object.keys(guard).length) local.set(LOGIN_GUARD_KEY, JSON.stringify(guard))
      else local.remove(LOGIN_GUARD_KEY)
    },
    refresh() {
      if (read()) publish()
    },
    batch(run) {
      batching++
      try {
        return run()
      } finally {
        batching--
        if (batching === 0 && unpublished) {
          unpublished = false
          publish()
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function browserStorage(kind: 'localStorage' | 'sessionStorage'): KeyValueStorage | null {
  // 站点数据被禁用时，连读这个属性都会抛错
  try { return typeof window === 'undefined' ? null : window[kind] } catch { return null }
}

/** 这个页面用的那一份。 */
export const accountStore = createAccountStore({ local: browserStorage('localStorage'), session: browserStorage('sessionStorage') })

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  ACCOUNT_STORAGE_KEYS,
  accountStore,
  login as loginAccount,
  logout as logoutAccount,
  register as registerAccount,
  resolveSession,
  signedOutMessage,
  usesInitialPassword,
  type Account,
  type AccountStore,
  type LoginInput,
  type RegisterInput,
  type Session,
} from '../../entities/account'
import { notify } from '../../shared/ui'
import { AuthContext, type AuthState } from './authContext'

/** setTimeout 的延时上限（约 24.8 天）。 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1
/** 初始密码的提醒多显示一会儿：要读完，还要来得及点「去修改」。 */
const INITIAL_PASSWORD_NOTICE_MS = 12_000
/** 登录在到期前这么短的时间里没有了：是别的标签页先一步发现它过期，不是有人点了退出。 */
const EXPIRY_SLACK_MS = 5_000

/**
 * 登录状态：谁登录着、登录和退出、为什么回到了登录页。
 * 账户保存在这个浏览器里（entities/account）；别的标签页登录、退出、改密码、停用账号时这里跟着变。
 */
export function AuthProvider({ store = accountStore, children }: { store?: AccountStore; children: ReactNode }) {
  const directory = useSyncExternalStore(store.subscribe, store.directory)
  const session = useSyncExternalStore(store.subscribe, store.session)
  /** 判断登录过没过期用的时间：到期时、页面回到前台时更新。 */
  const [now, setNow] = useState(() => Date.now())
  const [notice, setNotice] = useState<string | null>(null)
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false)
  const status = useMemo(() => resolveSession(directory, session, now), [directory, session, now])
  const user = status.state === 'signed-in' ? status.account : null

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || ACCOUNT_STORAGE_KEYS.includes(event.key)) store.refresh()
    }
    const recheck = () => {
      store.refresh()
      setNow(Date.now())
    }
    const onVisible = () => { if (document.visibilityState === 'visible') recheck() }
    window.addEventListener('storage', onStorage)
    document.addEventListener('visibilitychange', onVisible)
    // 从浏览器的后退缓存里恢复的页面：冻结期间别的标签页的改动它没收到
    window.addEventListener('pageshow', recheck)
    return () => {
      window.removeEventListener('storage', onStorage)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pageshow', recheck)
    }
  }, [store])

  const expiresAt = status.state === 'signed-in' ? status.session.expiresAt : null
  useEffect(() => {
    if (expiresAt === null) return
    const wait = Math.min(Math.max(0, expiresAt - Date.now()) + 50, MAX_TIMEOUT_MS)
    const timer = window.setTimeout(() => setNow(Date.now()), wait)
    return () => window.clearTimeout(timer)
  }, [expiresAt])

  /** 这个标签页自己点的「退出登录」：回到登录页不用说明原因。 */
  const leaving = useRef(false)
  /** 上一次渲染时还算数的那次登录：用来认出「刚才还登录着，现在没有了」。 */
  const lastSession = useRef<Session | null>(null)
  useEffect(() => {
    if (status.state === 'signed-in') {
      lastSession.current = status.session
      return
    }
    const previous = lastSession.current
    lastSession.current = null
    if (status.reason !== 'none') {
      // 登录不算数了（过期、改过密码、被停用或删除）：去掉它，登录页上说明原因
      setNotice(signedOutMessage(status.reason))
      setPasswordDialogOpen(false)
      store.endSession('current')
      return
    }
    if (!previous) return
    // 刚才还登录着，登录没有了
    setPasswordDialogOpen(false)
    if (leaving.current) {
      leaving.current = false
      return
    }
    // 不是这个标签页退出的：别的标签页点了退出，或者它先一步发现登录过期、把登录去掉了
    setNotice(Date.now() >= previous.expiresAt - EXPIRY_SLACK_MS ? signedOutMessage('expired') : '已在其他标签页退出登录。')
  }, [status, store])

  const openPasswordDialog = useCallback(() => setPasswordDialogOpen(true), [])
  const closePasswordDialog = useCallback(() => setPasswordDialogOpen(false), [])

  const signedIn = useCallback((account: Account) => {
    setNotice(null)
    setNow(Date.now())
    if (usesInitialPassword(account)) {
      notify.info('管理员还在用初始密码，知道它的人都能登录。建议现在改掉。', {
        title: '请修改初始密码',
        duration: INITIAL_PASSWORD_NOTICE_MS,
        action: { label: '去修改', onClick: openPasswordDialog },
      })
    }
  }, [openPasswordDialog])

  const login = useCallback(async (input: LoginInput) => {
    const outcome = await loginAccount(input, { store })
    if (outcome.ok) signedIn(outcome.account)
    return outcome
  }, [store, signedIn])

  const register = useCallback(async (input: RegisterInput) => {
    const outcome = await registerAccount(input, { store })
    if (outcome.ok) {
      signedIn(outcome.account)
      notify.success(`账号「${outcome.account.username}」已注册，并已登录。`)
    }
    return outcome
  }, [store, signedIn])

  const logout = useCallback(() => {
    leaving.current = true
    logoutAccount({ store })
    setNotice(null)
    setPasswordDialogOpen(false)
    // 上一个人的提示不留给下一个人
    notify.clear()
    // 回到不带参数的地址：下次登录进默认页，而不是上一个人离开时的那一页
    try { window.history.replaceState(null, '', window.location.pathname) } catch { /* 地址改不了也照常退出 */ }
  }, [store])

  const value = useMemo<AuthState>(() => ({
    user, directory, notice, login, register, logout, passwordDialogOpen, openPasswordDialog, closePasswordDialog,
  }), [user, directory, notice, login, register, logout, passwordDialogOpen, openPasswordDialog, closePasswordDialog])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

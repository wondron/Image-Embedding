import { useEffect, useRef, useState, type FormEvent } from 'react'
import { LoaderCircle, LogIn } from 'lucide-react'
import { SESSION_REMEMBER_MS, usernameKey } from '../../entities/account'
import { useAuth } from './authContext'
import { PasswordField, UsernameField } from './fields'
import { useFocusWhenReady } from './useFocusWhenReady'

interface LoginErrors {
  username?: string
  password?: string
  form?: string
}

const REMEMBER_DAYS = Math.round(SESSION_REMEMBER_MS / (24 * 60 * 60 * 1000))

/** 登录表单。`onRegister`：去注册（管理员关掉自助注册时为 null）。 */
export function LoginForm({ onRegister }: { onRegister: (() => void) | null }) {
  const { login, notice } = useAuth()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(true)
  const [pending, setPending] = useState(false)
  const [errors, setErrors] = useState<LoginErrors>({})
  /** 输错太多次：哪个账号、暂停到什么时候、还剩几秒。 */
  const [lock, setLock] = useState<{ key: string; until: number; seconds: number } | null>(null)
  const [forgotOpen, setForgotOpen] = useState(false)
  const usernameRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const focusWhenReady = useFocusWhenReady(pending)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const lockUntil = lock?.until
  useEffect(() => {
    if (lockUntil === undefined) return
    const timer = window.setInterval(() => {
      const seconds = Math.ceil((lockUntil - Date.now()) / 1000)
      setLock(current => seconds <= 0 || !current ? null : { ...current, seconds })
    }, 250)
    return () => window.clearInterval(timer)
  }, [lockUntil])

  // 暂停的是那一个账号：换一个账号可以照常登录
  const lockedSeconds = lock && lock.key === usernameKey(username) ? lock.seconds : 0

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending || lockedSeconds > 0) return
    const missing: LoginErrors = {}
    if (!username.trim()) missing.username = '请填写账号。'
    if (!password) missing.password = '请填写密码。'
    if (missing.username || missing.password) {
      setErrors(missing)
      const first = missing.username ? usernameRef : passwordRef
      first.current?.focus()
      return
    }
    setPending(true)
    setErrors({})
    try {
      const outcome = await login({ username, password, remember })
      // 登录成功时这个表单随即卸载
      if (outcome.ok || !mounted.current) return
      if (outcome.reason === 'locked') {
        setLock({ key: usernameKey(username), until: Date.now() + outcome.retryAfterMs, seconds: Math.ceil(outcome.retryAfterMs / 1000) })
        setPassword('')
        return
      }
      if (outcome.reason === 'disabled') {
        setErrors({ form: '这个账号已被停用，请联系管理员。' })
        return
      }
      setErrors({
        form: outcome.remaining <= 2
          ? `账号或密码不正确。再输错 ${outcome.remaining} 次，这个账号将暂停登录 1 分钟。`
          : '账号或密码不正确。',
      })
      setPassword('')
      focusWhenReady(passwordRef)
    } catch {
      if (mounted.current) setErrors({ form: '登录没有完成，请再试一次。' })
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  const formMessage = lockedSeconds > 0 ? `输错次数太多，请 ${lockedSeconds} 秒后再试。` : errors.form

  return <form className="auth-form" onSubmit={event => void submit(event)} noValidate aria-busy={pending}>
    {notice && !formMessage && <p className="auth-banner is-info" role="status">{notice}</p>}
    {formMessage && <p className="auth-banner is-error" role="alert">{formMessage}</p>}
    <UsernameField
      id="login-username"
      label="账号"
      value={username}
      inputRef={usernameRef}
      autoFocus
      disabled={pending}
      error={errors.username}
      onChange={value => { setUsername(value); setErrors(current => ({ ...current, username: undefined, form: undefined })) }}
    />
    <PasswordField
      id="login-password"
      label="密码"
      value={password}
      inputRef={passwordRef}
      autoComplete="current-password"
      disabled={pending}
      error={errors.password}
      onChange={value => { setPassword(value); setErrors(current => ({ ...current, password: undefined })) }}
    />
    <div className="auth-options">
      <label className="auth-check">
        <input type="checkbox" checked={remember} disabled={pending} onChange={event => setRemember(event.target.checked)} />
        <span>{REMEMBER_DAYS} 天内保持登录</span>
        <small>不勾选时，关掉这个标签页就退出</small>
      </label>
      <button
        type="button"
        className="text-button"
        aria-expanded={forgotOpen}
        aria-controls={forgotOpen ? 'login-forgot' : undefined}
        onClick={() => setForgotOpen(current => !current)}
      >忘记密码？</button>
    </div>
    {forgotOpen && <p className="auth-forgot" id="login-forgot">
      成员账号请管理员在「账号管理」里重置密码。管理员忘了密码，只能在浏览器设置里清除这个网站的数据：这里的账号会全部清空，管理员回到初始密码。
    </p>}
    <button type="submit" className="btn auth-submit" disabled={pending || lockedSeconds > 0}>
      {pending ? <LoaderCircle size={16} className="spin" /> : <LogIn size={16} />}
      {pending ? '正在登录…' : '登录'}
    </button>
    <p className="auth-switch">
      {onRegister
        ? <>还没有账号？<button type="button" className="text-button" disabled={pending} onClick={onRegister}>注册一个</button></>
        : '自助注册已关闭，需要账号请联系管理员。'}
    </p>
  </form>
}

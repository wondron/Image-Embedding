import { useEffect, useRef, useState, type FormEvent } from 'react'
import { LoaderCircle, UserPlus } from 'lucide-react'
import {
  PASSWORD_MAX, PASSWORD_MIN, USERNAME_MAX, USERNAME_MIN, passwordProblem, samePassword, usernameProblem, usernameTaken,
  type RegisterErrors,
} from '../../entities/account'
import { useAuth } from './authContext'
import { PasswordField, UsernameField } from './fields'
import { useFocusWhenReady } from './useFocusWhenReady'

type Field = 'username' | 'password' | 'confirm'

/** 注册表单：建一个成员账号，随即登录。`onLogin`：回到登录。 */
export function RegisterForm({ onLogin }: { onLogin: () => void }) {
  const { register, directory } = useAuth()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [pending, setPending] = useState(false)
  /** 离开过的字段：它的问题从那时起随输入显示（没碰过的字段不先亮红字）。 */
  const [touched, setTouched] = useState<Partial<Record<Field, boolean>>>({})
  /** 提交后服务一侧说的问题；改了对应的字段就清掉。 */
  const [submitted, setSubmitted] = useState<RegisterErrors>({})
  const refs = { username: useRef<HTMLInputElement>(null), password: useRef<HTMLInputElement>(null), confirm: useRef<HTMLInputElement>(null) }
  const focusWhenReady = useFocusWhenReady(pending)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // 和 entities/account 的 register 同一套规则，边输边提示
  const live: Record<Field, string | undefined> = {
    username: usernameProblem(username) ?? (usernameTaken(directory, username) ? '这个账号已经有人用了，换一个试试。' : undefined),
    password: passwordProblem(password, username) ?? undefined,
    confirm: !confirm ? '请再输入一次密码。' : samePassword(confirm, password) ? undefined : '两次输入的密码不一致。',
  }
  const shown = (field: Field): string | undefined => submitted[field] ?? (touched[field] ? live[field] : undefined)

  function edit(field: Field, value: string, set: (value: string) => void) {
    set(value)
    setSubmitted(current => current[field] || current.form ? { ...current, [field]: undefined, form: undefined } : current)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending) return
    setTouched({ username: true, password: true, confirm: true })
    const first = (['username', 'password', 'confirm'] as const).find(field => live[field])
    if (first) {
      refs[first].current?.focus()
      return
    }
    setPending(true)
    setSubmitted({})
    try {
      const outcome = await register({ username, password, confirm, remember: true })
      // 注册成功时已经登录，这个表单随即卸载
      if (outcome.ok || !mounted.current) return
      setSubmitted(outcome.errors)
      const invalid = (['username', 'password', 'confirm'] as const).find(field => outcome.errors[field])
      if (invalid) focusWhenReady(refs[invalid])
    } catch {
      if (mounted.current) setSubmitted({ form: '注册没有完成，请再试一次。' })
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  return <form className="auth-form" onSubmit={event => void submit(event)} noValidate aria-busy={pending}>
    {submitted.form && <p className="auth-banner is-error" role="alert">{submitted.form}</p>}
    <UsernameField
      id="register-username"
      label="账号"
      value={username}
      inputRef={refs.username}
      autoFocus
      disabled={pending}
      error={shown('username')}
      hint={`${USERNAME_MIN}–${USERNAME_MAX} 个字符，可以用中文、字母、数字和下划线`}
      onChange={value => edit('username', value, setUsername)}
      onBlur={() => setTouched(current => ({ ...current, username: true }))}
    />
    <PasswordField
      id="register-password"
      label="密码"
      value={password}
      inputRef={refs.password}
      autoComplete="new-password"
      strength
      disabled={pending}
      error={shown('password')}
      hint={`${PASSWORD_MIN}–${PASSWORD_MAX} 位`}
      onChange={value => edit('password', value, setPassword)}
      onBlur={() => setTouched(current => ({ ...current, password: true }))}
    />
    <PasswordField
      id="register-confirm"
      label="确认密码"
      value={confirm}
      inputRef={refs.confirm}
      autoComplete="new-password"
      disabled={pending}
      error={shown('confirm')}
      onChange={value => edit('confirm', value, setConfirm)}
      onBlur={() => setTouched(current => ({ ...current, confirm: true }))}
    />
    <button type="submit" className="btn auth-submit" disabled={pending}>
      {pending ? <LoaderCircle size={16} className="spin" /> : <UserPlus size={16} />}
      {pending ? '正在注册…' : '注册并登录'}
    </button>
    <p className="auth-note">账号保存在这台电脑的这个浏览器里，换一个浏览器或清除网站数据后需要重新注册。</p>
    <p className="auth-switch">已经有账号？<button type="button" className="text-button" disabled={pending} onClick={onLogin}>去登录</button></p>
  </form>
}

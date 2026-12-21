import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Check, LoaderCircle } from 'lucide-react'
import { Dialog } from '../../components/Dialog'
import {
  BUILTIN_ADMIN_PASSWORD, PASSWORD_MAX, PASSWORD_MIN, changePassword, usesInitialPassword,
  type ChangePasswordErrors,
} from '../../entities/account'
import { notify } from '../../shared/ui'
import { useAuth } from './authContext'
import { PasswordField } from './fields'
import { useFocusWhenReady } from './useFocusWhenReady'

type Field = 'current' | 'next' | 'confirm'

/** 「修改密码」：改登录着的这个账户的密码（AuthGate 在它打开时渲染）。 */
export function ChangePasswordDialog() {
  const { user, closePasswordDialog } = useAuth()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [pending, setPending] = useState(false)
  const [errors, setErrors] = useState<ChangePasswordErrors>({})
  const refs = { current: useRef<HTMLInputElement>(null), next: useRef<HTMLInputElement>(null), confirm: useRef<HTMLInputElement>(null) }
  const focusWhenReady = useFocusWhenReady(pending)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  if (!user) return null
  const account = user

  function edit(field: Field, value: string, set: (value: string) => void) {
    set(value)
    setErrors(existing => existing[field] || existing.form ? { ...existing, [field]: undefined, form: undefined } : existing)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setErrors({})
    try {
      const outcome = await changePassword(account.id, { current, next, confirm })
      if (!mounted.current) return
      if (outcome.ok) {
        notify.success('密码已修改。下次登录请用新密码。')
        closePasswordDialog()
        return
      }
      setErrors(outcome.errors)
      const invalid = (['current', 'next', 'confirm'] as const).find(field => outcome.errors[field])
      if (invalid) focusWhenReady(refs[invalid])
    } catch {
      if (mounted.current) setErrors({ form: '密码没有改成，请再试一次。' })
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  return <Dialog title="修改密码" size="sm" dismissDisabled={pending} onClose={closePasswordDialog}>
    <form className="settings-content auth-dialog-form" onSubmit={event => void submit(event)} noValidate aria-busy={pending}>
      <p>账号「{account.username}」。改完后，别处用旧密码登录着的都要重新登录。</p>
      {/* 给浏览器的密码管理器看的：新密码记到这个账号上 */}
      <input type="text" name="username" autoComplete="username" value={account.username} readOnly hidden />
      {errors.form && <p className="auth-banner is-error" role="alert">{errors.form}</p>}
      <PasswordField
        id="change-password-current"
        label="当前密码"
        value={current}
        inputRef={refs.current}
        autoComplete="current-password"
        dialogInitialFocus
        disabled={pending}
        error={errors.current}
        hint={usesInitialPassword(account) ? `还没改过：当前密码是初始密码 ${BUILTIN_ADMIN_PASSWORD}` : undefined}
        onChange={value => edit('current', value, setCurrent)}
      />
      <PasswordField
        id="change-password-next"
        label="新密码"
        value={next}
        inputRef={refs.next}
        autoComplete="new-password"
        strength
        disabled={pending}
        error={errors.next}
        hint={`${PASSWORD_MIN}–${PASSWORD_MAX} 位，不能和账号相同`}
        onChange={value => edit('next', value, setNext)}
      />
      <PasswordField
        id="change-password-confirm"
        label="确认新密码"
        value={confirm}
        inputRef={refs.confirm}
        autoComplete="new-password"
        disabled={pending}
        error={errors.confirm}
        onChange={value => edit('confirm', value, setConfirm)}
      />
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={closePasswordDialog}>取消</button>
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}
          {pending ? '正在保存…' : '保存新密码'}
        </button>
      </div>
    </form>
  </Dialog>
}

import { useState, type KeyboardEvent, type Ref } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { PASSWORD_STRENGTH_TEXT, passwordStrength } from '../../entities/account'
import { isImeComposing } from '../../shared/lib'
import './auth.css'

interface FieldProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  /** 字段下面的红字；有它时不显示 hint。 */
  error?: string
  hint?: string
  disabled?: boolean
  inputRef?: Ref<HTMLInputElement>
  /** 页面打开时就把光标放在这里。 */
  autoFocus?: boolean
  /** 所在的对话框打开时先聚焦它（components/Dialog）。 */
  dialogInitialFocus?: boolean
  onBlur?: () => void
}

function describedBy(id: string, error?: string, hint?: string): string | undefined {
  return error ? `${id}-error` : hint ? `${id}-hint` : undefined
}

function FieldNote({ id, error, hint }: { id: string; error?: string; hint?: string }) {
  if (error) return <p className="auth-field-error" id={`${id}-error`} role="alert">{error}</p>
  return hint ? <p className="auth-field-hint" id={`${id}-hint`}>{hint}</p> : null
}

/** 账号输入框。 */
export function UsernameField({ autoComplete = 'username', ...props }: FieldProps & { autoComplete?: 'username' | 'off' }) {
  const { id, label, value, onChange, error, hint, disabled, inputRef, autoFocus, dialogInitialFocus, onBlur } = props
  return <div className="auth-field">
    <label htmlFor={id}>{label}</label>
    <input
      ref={inputRef}
      id={id}
      className="input"
      type="text"
      name="username"
      value={value}
      disabled={disabled}
      autoFocus={autoFocus}
      data-dialog-initial-focus={dialogInitialFocus ? true : undefined}
      autoComplete={autoComplete}
      autoCapitalize="none"
      spellCheck={false}
      aria-invalid={Boolean(error)}
      aria-describedby={describedBy(id, error, hint)}
      onChange={event => onChange(event.target.value)}
      // 账号可以是中文：输入法选字时的回车是确认候选，不是提交表单
      onKeyDown={event => { if (event.key === 'Enter' && isImeComposing(event)) event.preventDefault() }}
      onBlur={onBlur}
    />
    <FieldNote id={id} error={error} hint={hint} />
  </div>
}

/**
 * 密码输入框：可以切换显示，打开了大写锁定时提醒。`strength`：新密码，在下面标出强弱（只提示，不拦）。
 */
export function PasswordField({ autoComplete, strength = false, ...props }: FieldProps & {
  /** 浏览器的密码管理器靠它区分「填已有的密码」和「保存新密码」。 */
  autoComplete: 'current-password' | 'new-password'
  strength?: boolean
}) {
  const { id, label, value, onChange, error, hint, disabled, inputRef, autoFocus, dialogInitialFocus, onBlur } = props
  const [shown, setShown] = useState(false)
  const [capsLock, setCapsLock] = useState(false)
  const level = strength ? passwordStrength(value) : 'none'
  const readCapsLock = (event: KeyboardEvent<HTMLInputElement>) => setCapsLock(event.getModifierState('CapsLock'))

  return <div className="auth-field">
    <label htmlFor={id}>{label}</label>
    <div className="auth-password">
      <input
        ref={inputRef}
        id={id}
        className="input"
        type={shown ? 'text' : 'password'}
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        data-dialog-initial-focus={dialogInitialFocus ? true : undefined}
        autoComplete={autoComplete}
        autoCapitalize="none"
        spellCheck={false}
        aria-invalid={Boolean(error)}
        aria-describedby={describedBy(id, error, hint)}
        onChange={event => onChange(event.target.value)}
        onKeyDown={readCapsLock}
        onKeyUp={readCapsLock}
        onBlur={() => { setCapsLock(false); onBlur?.() }}
      />
      <button
        type="button"
        className="auth-password-toggle"
        aria-label={shown ? `隐藏${label}` : `显示${label}`}
        aria-pressed={shown}
        title={shown ? '隐藏' : '显示'}
        disabled={disabled}
        onClick={() => setShown(current => !current)}
      >{shown ? <EyeOff size={16} /> : <Eye size={16} />}</button>
    </div>
    {capsLock && <p className="auth-caps" role="status">大写锁定已打开</p>}
    {level !== 'none' && <p className={`auth-strength is-${level}`}>
      <span className="auth-strength-bar" aria-hidden="true"><i /><i /><i /></span>
      <span>密码强度：{PASSWORD_STRENGTH_TEXT[level]}{level === 'weak' && '。8 位以上、字母数字符号混着用更安全'}</span>
    </p>}
    <FieldNote id={id} error={error} hint={hint} />
  </div>
}

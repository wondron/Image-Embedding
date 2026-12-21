import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Check, Info, KeyRound, LoaderCircle, Plus, ShieldCheck, ShieldOff, Trash2, UserCheck, UserX } from 'lucide-react'
import { Dialog } from '../../components/Dialog'
import {
  ACCOUNT_LIMIT, PASSWORD_MAX, PASSWORD_MIN, ROLE_TEXT, USERNAME_MAX, USERNAME_MIN,
  createAccount, findAccount, isBuiltinAdmin, manageProblem, removeAccount, resetPassword, setDisabled, setRegistrationOpen, setRole,
  usesInitialPassword,
  type Account, type AccountErrors, type AccountRole, type ManageAction, type ManageResult,
} from '../../entities/account'
import { formatLibraryTime } from '../../shared/lib'
import { notify } from '../../shared/ui'
import { PasswordField, UsernameField, accountInitial, useAuth, useFocusWhenReady } from '../auth'
import '../../components/ManagementViews.css'
import './account-admin.css'

function formatTime(value: number | null): string {
  return value ? formatLibraryTime(new Date(value).toISOString()) : '—'
}

/** 组件卸载后不再改它的状态（提交还在算摘要时对话框被关掉）。 */
function useMounted() {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  return mounted
}

const ROLE_NOTES: Readonly<Record<AccountRole, string>> = {
  member: '能用所有页面，不能管理账号',
  admin: '还能新建、停用、删除账号',
}

/** 「新建账号」：管理员替别人建一个账号（自助注册关着时只有这一条路）。 */
function CreateAccountDialog({ actorId, onClose }: { actorId: string; onClose: () => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRoleDraft] = useState<AccountRole>('member')
  const [pending, setPending] = useState(false)
  const [errors, setErrors] = useState<AccountErrors<'username' | 'password'>>({})
  const refs = { username: useRef<HTMLInputElement>(null), password: useRef<HTMLInputElement>(null) }
  const focusWhenReady = useFocusWhenReady(pending)
  const mounted = useMounted()

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setErrors({})
    try {
      const outcome = await createAccount(actorId, { username, password, role })
      if (!mounted.current) return
      if (outcome.ok) {
        notify.success(`账号「${outcome.account.username}」已创建，可以在这个浏览器的登录页登录。`)
        onClose()
        return
      }
      setErrors(outcome.errors)
      const invalid = (['username', 'password'] as const).find(field => outcome.errors[field])
      if (invalid) focusWhenReady(refs[invalid])
    } catch {
      if (mounted.current) setErrors({ form: '账号没有建成，请再试一次。' })
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  return <Dialog title="新建账号" size="sm" dismissDisabled={pending} onClose={onClose}>
    <form className="settings-content auth-dialog-form" onSubmit={event => void submit(event)} noValidate aria-busy={pending}>
      {errors.form && <p className="auth-banner is-error" role="alert">{errors.form}</p>}
      <UsernameField
        id="account-create-username"
        label="账号"
        value={username}
        inputRef={refs.username}
        autoComplete="off"
        dialogInitialFocus
        disabled={pending}
        error={errors.username}
        hint={`${USERNAME_MIN}–${USERNAME_MAX} 个字符，可以用中文、字母、数字和下划线`}
        onChange={value => { setUsername(value); setErrors(current => ({ ...current, username: undefined, form: undefined })) }}
      />
      <PasswordField
        id="account-create-password"
        label="密码"
        value={password}
        inputRef={refs.password}
        autoComplete="new-password"
        strength
        disabled={pending}
        error={errors.password}
        hint={`${PASSWORD_MIN}–${PASSWORD_MAX} 位。对方登录后可以自己改`}
        onChange={value => { setPassword(value); setErrors(current => ({ ...current, password: undefined, form: undefined })) }}
      />
      <fieldset className="acct-role" disabled={pending}>
        <legend>角色</legend>
        {(['member', 'admin'] as const).map(option => <label key={option} className={role === option ? 'is-checked' : undefined}>
          <input type="radio" name="account-create-role" value={option} checked={role === option} onChange={() => setRoleDraft(option)} />
          <span><strong>{ROLE_TEXT[option]}</strong><small>{ROLE_NOTES[option]}</small></span>
        </label>)}
      </fieldset>
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={onClose}>取消</button>
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}
          {pending ? '正在创建…' : '创建账号'}
        </button>
      </div>
    </form>
  </Dialog>
}

/** 「重置密码」：管理员给别的账号换一个密码。 */
function ResetPasswordDialog({ actorId, target, onClose }: { actorId: string; target: Account; onClose: () => void }) {
  const [password, setPassword] = useState('')
  const [pending, setPending] = useState(false)
  const [errors, setErrors] = useState<AccountErrors<'password'>>({})
  const input = useRef<HTMLInputElement>(null)
  const focusWhenReady = useFocusWhenReady(pending)
  const mounted = useMounted()

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setErrors({})
    try {
      const outcome = await resetPassword(actorId, target.id, password)
      if (!mounted.current) return
      if (outcome.ok) {
        notify.success(`「${target.username}」的密码已重置，请把新密码告诉对方。`)
        onClose()
        return
      }
      setErrors(outcome.errors)
      if (outcome.errors.password) focusWhenReady(input)
    } catch {
      if (mounted.current) setErrors({ form: '密码没有重置成，请再试一次。' })
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  return <Dialog title="重置密码" size="sm" dismissDisabled={pending} onClose={onClose}>
    <form className="settings-content auth-dialog-form" onSubmit={event => void submit(event)} noValidate aria-busy={pending}>
      <p>给账号「{target.username}」换一个新密码。它现在登录着的页面会退回登录页，要用新密码重新登录。</p>
      {/* 给浏览器的密码管理器看的：新密码是这个账号的，不是管理员自己的 */}
      <input type="text" name="username" autoComplete="username" value={target.username} readOnly hidden />
      {errors.form && <p className="auth-banner is-error" role="alert">{errors.form}</p>}
      <PasswordField
        id="account-reset-password"
        label="新密码"
        value={password}
        inputRef={input}
        autoComplete="new-password"
        strength
        dialogInitialFocus
        disabled={pending}
        error={errors.password}
        hint={`${PASSWORD_MIN}–${PASSWORD_MAX} 位，不能和账号相同`}
        onChange={value => { setPassword(value); setErrors({}) }}
      />
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={onClose}>取消</button>
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}
          {pending ? '正在保存…' : '重置密码'}
        </button>
      </div>
    </form>
  </Dialog>
}

/**
 * 「账号管理」（只有管理员能进）：这个浏览器里的登录账号，新建、重置密码、设为管理员、停用、删除，
 * 以及登录页能不能自己注册。
 */
export function AccountsPanel() {
  const { user, directory, openPasswordDialog } = useAuth()
  const [creating, setCreating] = useState(false)
  // 记 id 不记对象：别的标签页删了这个账号，对话框跟着关
  const [resettingId, setResettingId] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)
  if (!user) return null
  const actor = user
  const accounts = directory.accounts
  const resetting = resettingId ? findAccount(directory, resettingId) : null
  const removing = removingId ? findAccount(directory, removingId) : null
  const admins = accounts.filter(account => account.role === 'admin').length
  const disabled = accounts.filter(account => account.disabled).length
  const full = accounts.length >= ACCOUNT_LIMIT

  const can = (target: Account, action: ManageAction) => manageProblem(actor, target, action) === null

  function report(result: ManageResult, done: string) {
    if (result.ok) notify.success(done)
    else notify.error(result.message, { title: '没有改成' })
  }

  function confirmRemove(target: Account) {
    setRemovingId(null)
    report(removeAccount(actor.id, target.id), `账号「${target.username}」已删除。`)
  }

  return <div className="mg-page acct-page">
    <div className="acct-head">
      <p className="acct-summary">
        共 {accounts.length} 个账号，其中管理员 {admins} 个{disabled > 0 && `，已停用 ${disabled} 个`}。
      </p>
      <button
        type="button"
        className="mg-btn mg-primary"
        disabled={full}
        title={full ? `账号已经有 ${ACCOUNT_LIMIT} 个，先删掉不用的再建` : undefined}
        onClick={() => setCreating(true)}
      ><Plus size={16} />新建账号</button>
    </div>

    <section className="mg-panel" aria-label="账号列表">
      <div className="acct-table-scroll">
        <table className="acct-table">
          <thead><tr>
            <th scope="col">账号</th>
            <th scope="col">角色</th>
            <th scope="col">状态</th>
            <th scope="col">创建时间</th>
            <th scope="col">上次登录</th>
            <th scope="col">操作</th>
          </tr></thead>
          <tbody>{accounts.map(account => {
            const self = account.id === actor.id
            const builtin = isBuiltinAdmin(account)
            const actions = <>
              {self && <button type="button" className="mg-text-button" onClick={openPasswordDialog}><KeyRound size={14} />修改密码</button>}
              {can(account, 'reset-password') && <button type="button" className="mg-text-button" onClick={() => setResettingId(account.id)}><KeyRound size={14} />重置密码</button>}
              {can(account, 'promote') && <button type="button" className="mg-text-button" onClick={() => report(setRole(actor.id, account.id, 'admin'), `「${account.username}」现在是管理员。`)}><ShieldCheck size={14} />设为管理员</button>}
              {can(account, 'demote') && <button type="button" className="mg-text-button" onClick={() => report(setRole(actor.id, account.id, 'member'), `「${account.username}」不再是管理员。`)}><ShieldOff size={14} />取消管理员</button>}
              {can(account, 'disable') && <button type="button" className="mg-text-button" onClick={() => report(setDisabled(actor.id, account.id, true), `账号「${account.username}」已停用，不能再登录。`)}><UserX size={14} />停用</button>}
              {can(account, 'enable') && <button type="button" className="mg-text-button" onClick={() => report(setDisabled(actor.id, account.id, false), `账号「${account.username}」已启用。`)}><UserCheck size={14} />启用</button>}
              {can(account, 'remove') && <button type="button" className="mg-text-button acct-danger" onClick={() => setRemovingId(account.id)}><Trash2 size={14} />删除</button>}
            </>
            return <tr key={account.id} className={account.disabled ? 'is-disabled' : undefined}>
              <th scope="row">
                <span className="acct-name">
                  <span className="user-avatar" aria-hidden="true">{accountInitial(account.username)}</span>
                  <span className="acct-username">{account.username}</span>
                  {self && <span className="acct-tag is-self">当前登录</span>}
                  {builtin && <span className="acct-tag" title="内置管理员不能停用或删除，密码只能由它自己修改">内置</span>}
                </span>
              </th>
              <td>{ROLE_TEXT[account.role]}</td>
              <td>
                {account.disabled
                  ? <span className="acct-state is-off">已停用</span>
                  : usesInitialPassword(account)
                    ? <span className="acct-state is-warn" title="还在用初始密码，知道它的人都能登录">初始密码未改</span>
                    : <span className="acct-state is-on">正常</span>}
              </td>
              <td className="acct-time">{builtin ? '—' : formatTime(account.createdAt)}</td>
              <td className="acct-time">{formatTime(account.lastLoginAt)}</td>
              <td><div className="acct-actions">{actions}</div></td>
            </tr>
          })}</tbody>
        </table>
      </div>
      {accounts.length === 1 && <p className="acct-empty">还没有其他账号。点「新建账号」添加一个，或者让对方在登录页自己注册。</p>}
    </section>

    <section className="mg-panel acct-setting" aria-label="注册设置">
      <label className="acct-switch">
        <input
          type="checkbox"
          checked={directory.settings.registrationOpen}
          onChange={event => {
            const open = event.target.checked
            report(setRegistrationOpen(actor.id, open), open ? '登录页可以注册账号了。' : '登录页不再提供注册。')
          }}
        />
        <span>
          <strong>允许在登录页注册账号</strong>
          <small>关掉后，登录页不再提供注册，只有管理员能在这里新建账号。</small>
        </span>
      </label>
    </section>

    <div className="mg-info">
      <Info aria-hidden="true" />
      <p>这些账号保存在这台电脑的这个浏览器里，只在这里能登录：换一个浏览器、换一台电脑或清除网站数据后，它们都不在了，管理员回到初始密码。这里管的是谁能打开页面，后端接口本身没有登录校验。</p>
    </div>

    {creating && <CreateAccountDialog actorId={actor.id} onClose={() => setCreating(false)} />}
    {resetting && <ResetPasswordDialog actorId={actor.id} target={resetting} onClose={() => setResettingId(null)} />}
    {removing && <Dialog title="删除账号" size="sm" onClose={() => setRemovingId(null)}>
      <div className="settings-content">
        <p>删除账号「{removing.username}」？删除后不能恢复，它现在登录着的页面会退回登录页。只是暂时不让它登录的话，用「停用」。</p>
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" data-dialog-initial-focus onClick={() => setRemovingId(null)}>取消</button>
          <button type="button" className="btn acct-remove" onClick={() => confirmRemove(removing)}><Trash2 size={16} />删除账号</button>
        </div>
      </div>
    </Dialog>}
  </div>
}

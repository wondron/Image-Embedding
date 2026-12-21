import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronDown, KeyRound, LogOut, UsersRound } from 'lucide-react'
import { Dialog } from '../../components/Dialog'
import { ROLE_TEXT, usesInitialPassword } from '../../entities/account'
import { useAuth } from './authContext'
import './auth.css'

/** 头像里的字：账号的第一个字符。 */
export function accountInitial(username: string): string {
  return Array.from(username)[0]?.toUpperCase() ?? '?'
}

/**
 * 顶栏右上角的账号菜单：修改密码、账号管理（`onOpenAccounts`，只给管理员传）、退出登录。
 * 键盘：方向键在菜单项之间移动，Home / End 到头尾，Esc 关闭并回到按钮。
 */
export function UserMenu({ onOpenAccounts }: { onOpenAccounts?: () => void }) {
  const { user, logout, openPasswordDialog } = useAuth()
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  /** 打开后先聚焦哪一项：向上键打开时是最后一项。 */
  const focusOnOpen = useRef<'first' | 'last'>('first')
  const menuId = useId()

  const items = () => Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])

  useEffect(() => {
    if (!open) return
    const all = items()
    const first = focusOnOpen.current === 'last' ? all[all.length - 1] : all[0]
    first?.focus()
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  if (!user) return null

  function show(focus: 'first' | 'last') {
    focusOnOpen.current = focus
    setOpen(true)
  }

  function close(returnFocus: boolean) {
    setOpen(false)
    if (returnFocus) trigger.current?.focus()
  }

  /** 选了一项：先把焦点放回按钮（随后打开的对话框关闭时，焦点回到这里），再做事。 */
  function choose(action: () => void) {
    close(true)
    action()
  }

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      show(event.key === 'ArrowUp' ? 'last' : 'first')
    }
  }

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const all = items()
    const index = all.indexOf(document.activeElement as HTMLElement)
    const move = (next: number) => {
      event.preventDefault()
      all[(next + all.length) % all.length]?.focus()
    }
    switch (event.key) {
      case 'ArrowDown': move(index + 1); break
      case 'ArrowUp': move(index <= 0 ? all.length - 1 : index - 1); break
      case 'Home': move(0); break
      case 'End': move(all.length - 1); break
      case 'Escape':
        event.preventDefault()
        event.stopPropagation()
        close(true)
        break
      // 焦点接着往下走，菜单不留在身后
      case 'Tab': setOpen(false); break
    }
  }

  const initialPassword = usesInitialPassword(user)

  return <div className="user-menu" ref={root}>
    <button
      ref={trigger}
      type="button"
      className="user-menu-trigger"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      aria-label={`账号菜单：${user.username}`}
      title={`${user.username}（${ROLE_TEXT[user.role]}）`}
      onClick={() => open ? close(false) : show('first')}
      onKeyDown={onTriggerKeyDown}
    >
      <span className="user-avatar" aria-hidden="true">{accountInitial(user.username)}</span>
      <span className="user-menu-name">{user.username}</span>
      {initialPassword && <span className="user-menu-dot" aria-hidden="true" />}
      <ChevronDown size={14} aria-hidden="true" />
    </button>
    {open && <div className="user-menu-list" id={menuId} ref={menu} role="menu" aria-label="账号菜单" onKeyDown={onMenuKeyDown}>
      <div className="user-menu-who">
        <strong>{user.username}</strong>
        <span>{ROLE_TEXT[user.role]}</span>
      </div>
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(openPasswordDialog)}>
        <KeyRound size={15} aria-hidden="true" />
        <span>修改密码</span>
        {initialPassword && <em>还是初始密码</em>}
      </button>
      {onOpenAccounts && <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(onOpenAccounts)}>
        <UsersRound size={15} aria-hidden="true" />
        <span>账号管理</span>
      </button>}
      <div className="user-menu-rule" role="separator" />
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(() => setConfirming(true))}>
        <LogOut size={15} aria-hidden="true" />
        <span>退出登录</span>
      </button>
    </div>}
    {confirming && <Dialog title="退出登录" size="sm" onClose={() => setConfirming(false)}>
      <div className="settings-content">
        <p>退出后需要重新登录才能进入页面，这个浏览器里保持登录的其他标签页也会一起退出。页面上还没做完的操作（上传、批量搜索）不会保留。</p>
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={() => setConfirming(false)}>取消</button>
          <button type="button" className="btn btn-primary" data-dialog-initial-focus onClick={logout}><LogOut size={16} />退出登录</button>
        </div>
      </div>
    </Dialog>}
  </div>
}

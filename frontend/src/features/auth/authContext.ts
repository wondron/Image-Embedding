import { createContext, useContext } from 'react'
import type { Account, AccountDirectory, LoginInput, LoginOutcome, RegisterInput, RegisterOutcome } from '../../entities/account'

export interface AuthState {
  /** 登录着的账户；没登录时为 null。 */
  user: Account | null
  /** 这个浏览器里的账户表（登录页的注册开关、「账号管理」用）。 */
  directory: AccountDirectory
  /** 登录页上要说明的事：为什么又回到了这里（登录过期、账号被停用……）。 */
  notice: string | null
  login: (input: LoginInput) => Promise<LoginOutcome>
  register: (input: RegisterInput) => Promise<RegisterOutcome>
  logout: () => void
  /** 「修改密码」对话框（用户菜单和初始密码的提醒都能打开它）。 */
  passwordDialogOpen: boolean
  openPasswordDialog: () => void
  closePasswordDialog: () => void
}

export const AuthContext = createContext<AuthState | null>(null)

/** 登录状态和登录、退出等操作（AuthProvider 提供）。 */
export function useAuth(): AuthState {
  const state = useContext(AuthContext)
  if (!state) throw new Error('useAuth 要在 <AuthProvider> 里面用')
  return state
}

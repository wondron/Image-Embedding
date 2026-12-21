import { Fragment, type ReactNode } from 'react'
import { ChangePasswordDialog } from './ChangePasswordDialog'
import { useAuth } from './authContext'

/**
 * 登录守卫：没登录时只渲染 `fallback`（登录页），`children` 根本不挂载，页面和它的请求都进不去。
 * 换了一个账户登录时 `children` 重新挂载，上一个人留在页面里的状态不带过来。
 */
export function AuthGate({ fallback, children }: { fallback: ReactNode; children: ReactNode }) {
  const { user, passwordDialogOpen } = useAuth()
  if (!user) return <>{fallback}</>
  return <Fragment key={user.id}>
    {children}
    {passwordDialogOpen && <ChangePasswordDialog />}
  </Fragment>
}

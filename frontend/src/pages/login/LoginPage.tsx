import { useEffect, useState } from 'react'
import { LoginForm, RegisterForm, useAuth } from '../../features/auth'
import { StatusOverlay } from '../../shared/ui'
import { LibraryMosaic } from './LibraryMosaic'
import './login.css'

/** 和 public/favicon.svg 同一个图形。 */
function BrandMark() {
  return <svg className="login-brand-mark" viewBox="0 0 40 40" aria-hidden="true">
    <rect width="40" height="40" rx="7" fill="#e4edfa" />
    <rect x="12" y="10" width="19" height="19" rx="3" fill="#fff" stroke="#6d8ebd" strokeWidth="1.7" />
    <path d="M9 15H7v17h18v-2m-11-4 5-5 4 4 3-3 3 4" fill="none" stroke="#6d8ebd" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" />
    <circle cx="25" cy="16" r="2" fill="#a3bbdc" />
  </svg>
}

/**
 * 没登录时整页只有它（AuthGate 的 fallback）：登录，或者注册一个账号。
 * 地址不变：从哪个页面的链接来的，登录后就进哪个页面。
 */
export function LoginPage() {
  const { directory } = useAuth()
  const registrationOpen = directory.settings.registrationOpen
  const [mode, setMode] = useState<'login' | 'register'>('login')
  // 正填着注册表单时管理员关掉了自助注册（别的标签页）：回到登录
  const shown = mode === 'register' && registrationOpen ? 'register' : 'login'

  useEffect(() => {
    const title = document.title
    document.title = `登录 - ${title}`
    return () => { document.title = title }
  }, [])

  return <div className="login-page">
    <header className="login-brand">
      <BrandMark />
      <div><b>食图</b><small>食材图像管理工作台</small></div>
    </header>
    <main className="login-main">
      <div className="login-card">
        <h1>{shown === 'login' ? '登录' : '注册账号'}</h1>
        <p className="login-lead">{shown === 'login' ? '登录后进入「图片数据」。' : '注册后直接登录，进入「图片数据」。'}</p>
        {shown === 'login'
          ? <LoginForm key="login" onRegister={registrationOpen ? () => setMode('register') : null} />
          : <RegisterForm key="register" onLogin={() => setMode('login')} />}
      </div>
    </main>
    <aside className="login-showcase">
      <div className="login-pitch">
        <p className="login-headline"><span>拿一张图，</span><span>找出图库里最像的那几张</span></p>
        <p>以图搜图、整理图片数据、跟进入库任务，都在这个工作台里。</p>
      </div>
      <LibraryMosaic />
    </aside>
    <StatusOverlay />
  </div>
}

import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { AuthGate, AuthProvider } from './features/auth'
import { LoginPage } from './pages/login'
import './styles.css'

// 没登录时只有登录页：<App /> 不挂载，页面和它的请求都进不去
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AuthProvider>
      <AuthGate fallback={<LoginPage />}><App /></AuthGate>
    </AuthProvider>
  </React.StrictMode>,
)

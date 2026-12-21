import { createRouter, createWebHistory } from 'vue-router'
import axios from 'axios'
import { setRouteLoading } from '../composables/useToast.js'

const routes = [
  { name: 'dashboard', path: '/', component: () => import('../views/dashboard.vue') },
  { name: 'auth', path: '/auth', component: () => import('../views/auth.vue') },
  { name: 'settings', path: '/settings', component: () => import('../views/settings.vue') },
  { name: 'statistics', path: '/statistics', component: () => import('../views/statistics.vue') },
  { name: 'chat', path: '/chat', component: () => import('../views/chat.vue') },
  { name: 'logs', path: '/logs', component: () => import('../views/logs.vue') },
  { name: 'diagnostics', path: '/diagnostics', component: () => import('../views/diagnostics.vue') },
  { path: '/:pathMatch(.*)*', redirect: '/' }
]

const ADMIN_ONLY = ['/', '/settings', '/statistics', '/logs', '/diagnostics']
const VERIFY_TTL_MS = 60_000

const router = createRouter({
  history: createWebHistory(),
  routes
})

/* 验权结果缓存 + 并发去重：避免每次导航都打一次 /verify，也避免并发导航重复请求 */
let verifyCache = { key: null, value: null, at: 0 }
let pendingVerify = null

export function clearVerifyCache() {
  verifyCache = { key: null, value: null, at: 0 }
  pendingVerify = null
}

function verifyKey(apiKey) {
  if (verifyCache.key === apiKey && verifyCache.value && Date.now() - verifyCache.at < VERIFY_TTL_MS) {
    return Promise.resolve(verifyCache.value)
  }
  if (pendingVerify) return pendingVerify
  pendingVerify = axios.post('/verify', { apiKey })
    .then(response => {
      verifyCache = { key: apiKey, value: response.data, at: Date.now() }
      return response.data
    })
    .finally(() => { pendingVerify = null })
  return pendingVerify
}

const clearLocalSession = () => {
  localStorage.removeItem('apiKey')
  localStorage.removeItem('isAdmin')
  clearVerifyCache()
}

const toAuth = (next, reason, redirect) => {
  setRouteLoading(false)
  next({ path: '/auth', query: redirect ? { reason, redirect } : { reason } })
}

router.beforeEach(async (to, from, next) => {
  if (to.path === '/auth') {
    setRouteLoading(false)
    next()
    return
  }

  const apiKey = localStorage.getItem('apiKey')
  if (!apiKey) {
    toAuth(next, 'missing', to.fullPath)
    return
  }

  setRouteLoading(true)
  try {
    const result = await verifyKey(apiKey)
    if (result?.status !== 200) {
      clearLocalSession()
      toAuth(next, 'expired', to.fullPath)
      return
    }

    const isAdmin = Boolean(result.isAdmin)
    localStorage.setItem('isAdmin', isAdmin.toString())

    if (ADMIN_ONLY.includes(to.path) && !isAdmin) {
      // 权限不足不清除凭据，用户仍可回到对话测试台
      toAuth(next, 'forbidden', to.fullPath)
      return
    }
    next()
  } catch (_) {
    clearLocalSession()
    toAuth(next, 'expired', to.fullPath)
  } finally {
    setRouteLoading(false)
  }
})

export default router

// 全局反馈层：Toast / 确认对话框 / 路由加载指示
// 取代此前散落在各页的原生 alert() / confirm() 与 dashboard 自建 Toast。
import { ref } from 'vue'

export const toasts = ref([])
export const confirmState = ref(null)
export const routeLoading = ref(false)

let seq = 0
const timers = new Map()

const dismiss = (id) => {
  const timer = timers.get(id)
  if (timer) { clearTimeout(timer); timers.delete(id) }
  toasts.value = toasts.value.filter(item => item.id !== id)
}

export function useToast() {
  const push = (message, type = 'info', options = {}) => {
    const id = ++seq
    toasts.value = [...toasts.value, {
      id,
      message: String(message ?? ''),
      type: ['success', 'warning', 'error', 'info'].includes(type) ? type : 'info',
      detail: options.detail || '',
    }]
    const ttl = options.duration ?? (type === 'error' ? 6500 : 4200)
    if (ttl > 0) timers.set(id, setTimeout(() => dismiss(id), ttl))
    return id
  }

  return {
    push,
    success: (message, options) => push(message, 'success', options),
    warning: (message, options) => push(message, 'warning', options),
    error: (message, options) => push(message, 'error', options),
    info: (message, options) => push(message, 'info', options),
    dismiss,
  }
}

/**
 * 异步确认框。用法：
 *   if (!(await ask({ title: '删除账号', description: '不可恢复', danger: true }))) return
 * 返回 Promise<boolean>，由全局 AppConfirm 组件渲染。
 */
export function useConfirm() {
  const ask = ({ title = '', description = '', confirmText = '确认', cancelText = '取消', danger = false } = {}) =>
    new Promise((resolve) => {
      confirmState.value = { title, description, confirmText, cancelText, danger, resolve }
    })

  const answer = (ok) => {
    const pending = confirmState.value
    confirmState.value = null
    pending?.resolve(Boolean(ok))
  }

  return { ask, answer }
}

export function setRouteLoading(value) {
  routeLoading.value = Boolean(value)
}

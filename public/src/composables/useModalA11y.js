// 为项目里既有（以及新增）的 .modal-mask 弹窗补齐可达性：
// role=dialog / aria-modal / aria-labelledby / 初始焦点 / Tab 循环 / Esc 关闭 / 焦点回位。
// 采用 MutationObserver 全局增强，避免逐个改造 dashboard 的 14 个模态。
// 自带实现的弹窗加 data-a11y-owned="1" 可跳过。
import { onBeforeUnmount, onMounted } from 'vue'

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
let labelSeq = 0

export function useModalA11y() {
  let observer
  let lastFocused = null
  let activeMask = null

  const cardOf = (mask) => mask.querySelector('.modal-card') || mask.firstElementChild

  const setupMask = (mask) => {
    if (mask.hasAttribute('data-a11y')) return
    mask.setAttribute('data-a11y', '1')
    if (mask.hasAttribute('data-a11y-owned')) return

    const card = cardOf(mask)
    if (!card) return
    card.setAttribute('role', 'dialog')
    card.setAttribute('aria-modal', 'true')
    if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1')

    const heading = card.querySelector('h1,h2,h3,.modal-title')
    if (heading && !card.getAttribute('aria-labelledby')) {
      if (!heading.id) heading.id = `modal-label-${++labelSeq}`
      card.setAttribute('aria-labelledby', heading.id)
    }

    if (activeMask !== mask) {
      lastFocused = document.activeElement
      activeMask = mask
      requestAnimationFrame(() => {
        if (!mask.isConnected) return
        const first = card.querySelector(FOCUSABLE)
        ;(first || card).focus?.({ preventScroll: true })
      })
    }
  }

  const sync = () => {
    document.querySelectorAll('.modal-mask').forEach(setupMask)
    if (activeMask && !activeMask.isConnected) {
      activeMask = null
      if (lastFocused?.isConnected) lastFocused.focus?.({ preventScroll: true })
      lastFocused = null
    }
  }

  const onKeydown = (event) => {
    const mask = activeMask?.isConnected
      ? activeMask
      : [...document.querySelectorAll('.modal-mask')].pop()
    if (!mask) return
    const card = cardOf(mask)
    if (!card) return

    if (event.key === 'Escape') {
      // 派发到遮罩本身可命中 Vue 的 @click.self；绑定类弹窗若刻意禁关则不会响应
      event.preventDefault()
      mask.click()
      return
    }

    if (event.key !== 'Tab') return
    const nodes = [...card.querySelectorAll(FOCUSABLE)].filter(el => el.offsetParent !== null)
    if (!nodes.length) { event.preventDefault(); card.focus(); return }
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    if (event.shiftKey && (document.activeElement === first || document.activeElement === card)) {
      event.preventDefault(); last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus()
    }
  }

  onMounted(() => {
    observer = new MutationObserver(sync)
    observer.observe(document.body, { childList: true, subtree: true })
    document.addEventListener('keydown', onKeydown, true)
    sync()
  })

  onBeforeUnmount(() => {
    observer?.disconnect()
    document.removeEventListener('keydown', onKeydown, true)
  })
}

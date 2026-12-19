// 用户偏好与设计 token 运行时：主题 / 品牌白标 / 语言 / 图表取色
// 色值的唯一来源仍是 src/style.css 的 :root；这里只做覆盖与读取。
import { reactive } from 'vue'

const THEME_KEY = 'qwen2api.theme'
const BRAND_KEY = 'qwen2api.brand'
const LOCALE_KEY = 'qwen2api.locale'

export const BRAND_DEFAULTS = {
  name: 'Qwen2API',
  sub: '控制台',
  logoText: 'Q',
  primary: '#2563eb',
  accent: '#0ea5e9',
}

export const brandState = reactive({ ...BRAND_DEFAULTS })

const read = (key) => {
  try { return localStorage.getItem(key) } catch (_) { return null }
}
const write = (key, value) => {
  try { localStorage.setItem(key, value) } catch (_) { /* 隐私模式下忽略 */ }
}

const hexToRgb = (hex) => {
  const value = String(hex || '').replace('#', '')
  const full = value.length === 3 ? value.split('').map(c => c + c).join('') : value
  if (!/^[0-9a-f]{6}$/i.test(full)) return [37, 99, 235]
  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16))
}
const mix = (a, b, weight) => {
  const [r1, g1, b1] = hexToRgb(a)
  const [r2, g2, b2] = hexToRgb(b)
  const ch = (x, y) => Math.round(x * (1 - weight) + y * weight)
  return `rgb(${ch(r1, r2)}, ${ch(g1, g2)}, ${ch(b1, b2)})`
}

/* ------------------------------- 主题 ------------------------------- */

export function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
}

export function applyTheme(theme, persist = true) {
  const next = theme === 'dark' ? 'dark' : 'light'
  document.documentElement.setAttribute('data-theme', next)
  if (persist) write(THEME_KEY, next)
  window.dispatchEvent(new CustomEvent('qwen2api:theme', { detail: next }))
  return next
}

export function toggleTheme() {
  return applyTheme(currentTheme() === 'dark' ? 'light' : 'dark')
}

export function initTheme() {
  const saved = read(THEME_KEY)
  let theme
  if (saved === 'light' || saved === 'dark') theme = saved
  else theme = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  applyTheme(theme, false)
  applyBrand(loadBrand(), false)
  return theme
}

/** 主题变化时通知图表等命令式渲染重绘 */
export function onThemeChange(handler) {
  const wrapped = () => handler(currentTheme())
  window.addEventListener('qwen2api:theme', wrapped)
  const media = window.matchMedia?.('(prefers-color-scheme: dark)')
  media?.addEventListener?.('change', () => {
    if (!read(THEME_KEY)) applyTheme(media.matches ? 'dark' : 'light', false)
  })
  return () => {
    window.removeEventListener('qwen2api:theme', wrapped)
  }
}

/* ---------------------------- 品牌 / 白标 ---------------------------- */

export function loadBrand() {
  try {
    const raw = JSON.parse(read(BRAND_KEY) || '{}')
    return { ...BRAND_DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  } catch (_) {
    return { ...BRAND_DEFAULTS }
  }
}

export function applyBrand(config = {}, persist = true) {
  const next = { ...BRAND_DEFAULTS, ...config }
  const root = document.documentElement
  root.style.setProperty('--brand-600', next.primary)
  root.style.setProperty('--brand-500', mix(next.primary, '#ffffff', 0.18))
  root.style.setProperty('--brand-700', mix(next.primary, '#000000', 0.18))
  root.style.setProperty('--chart-input', next.primary)
  root.style.setProperty('--brand-gradient', `linear-gradient(135deg, ${next.primary} 0%, ${next.accent} 55%, #22d3ee 100%)`)
  root.style.setProperty('--brand-gradient-btn', `linear-gradient(90deg, ${next.primary} 0%, ${next.accent} 100%)`)
  root.style.setProperty('--brand-gradient-btn-hover', `linear-gradient(90deg, ${mix(next.primary, '#000000', 0.14)} 0%, ${mix(next.accent, '#000000', 0.14)} 100%)`)
  root.style.setProperty('--brand-gradient-btn-active', `linear-gradient(90deg, ${mix(next.primary, '#000000', 0.26)} 0%, ${mix(next.accent, '#000000', 0.26)} 100%)`)
  Object.assign(brandState, next)
  if (persist) write(BRAND_KEY, JSON.stringify(next))
  window.dispatchEvent(new CustomEvent('qwen2api:brand', { detail: next }))
  return next
}

export function resetBrand() {
  try { localStorage.removeItem(BRAND_KEY) } catch (_) { /* noop */ }
  const root = document.documentElement
  ;['--brand-600', '--brand-500', '--brand-700', '--chart-input', '--brand-gradient',
    '--brand-gradient-btn', '--brand-gradient-btn-hover', '--brand-gradient-btn-active']
    .forEach(key => root.style.removeProperty(key))
  Object.assign(brandState, BRAND_DEFAULTS)
  window.dispatchEvent(new CustomEvent('qwen2api:brand', { detail: { ...BRAND_DEFAULTS } }))
}

/* ------------------------------- 语言 ------------------------------- */

export function getLocale() {
  const saved = read(LOCALE_KEY)
  return saved === 'en' ? 'en' : 'zh'
}

export function setLocale(locale) {
  const next = locale === 'en' ? 'en' : 'zh'
  write(LOCALE_KEY, next)
  window.dispatchEvent(new CustomEvent('qwen2api:locale', { detail: next }))
  return next
}

/* --------------------------- 图表 / token --------------------------- */

export function chartPalette() {
  const style = getComputedStyle(document.documentElement)
  const get = (key, fallback) => (style.getPropertyValue(key) || '').trim() || fallback
  return {
    input: get('--chart-input', '#2563eb'),
    output: get('--chart-output', '#0891b2'),
    grid: get('--chart-grid', 'rgba(100,116,139,.22)'),
    tick: get('--chart-tick', '#64748b'),
    tooltipBg: get('--chart-tooltip-bg', 'rgba(15,23,42,.92)'),
    tooltipText: get('--chart-tooltip-text', '#f8fafc'),
  }
}

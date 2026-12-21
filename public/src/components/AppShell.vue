<template>
  <div class="app-shell flex h-screen w-full overflow-hidden">
    <!-- 移动端遮罩 -->
    <transition name="fade">
      <div v-if="mobileOpen" class="fixed inset-0 z-30 bg-slate-900/35 backdrop-blur-sm lg:hidden" aria-hidden="true" @click="mobileOpen = false"></div>
    </transition>

    <!-- 侧栏 -->
    <aside
      class="app-sidebar fixed inset-y-0 left-0 z-40 flex w-[248px] shrink-0 flex-col border-r border-white/20 bg-transparent backdrop-blur-none transition-transform duration-200 lg:static lg:translate-x-0"
      :class="mobileOpen ? 'translate-x-0' : '-translate-x-full'">
      <div class="flex items-center gap-3 px-5 py-5">
        <div class="ocean-accent flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-lg font-black text-white shadow-lg shadow-sky-300/50">{{ brandState.logoText }}</div>
        <div class="min-w-0">
          <div class="truncate text-sm font-bold text-slate-900">{{ brandState.name }}</div>
          <div class="truncate text-xs text-slate-400">{{ brandState.sub }}</div>
        </div>
      </div>

      <nav class="flex-1 space-y-1 overflow-y-auto px-3 pb-3" :aria-label="t('nav.mainNav')">
        <router-link
          v-for="item in visibleNav"
          :key="item.path"
          :to="item.path"
          class="group flex min-h-[44px] items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-semibold transition-colors"
          :class="isActive(item.path)
            ? 'ocean-accent text-white shadow-md shadow-sky-200/70'
            : 'text-slate-600 hover:bg-white/75 hover:text-sky-700'"
          :aria-current="isActive(item.path) ? 'page' : undefined"
          @click="mobileOpen = false">
          <span class="shrink-0" aria-hidden="true" v-html="item.icon"></span>
          <span class="min-w-0 flex-1 truncate">{{ t(item.label) }}</span>
        </router-link>
      </nav>

      <div class="border-t border-slate-200/70 px-3 py-3">
        <div class="mb-2 flex items-center justify-between px-2">
          <span class="text-xs text-slate-400">{{ t('nav.role') }}</span>
          <span class="badge" :class="isAdmin ? 'badge-info' : 'badge-muted'">{{ isAdmin ? t('nav.admin') : t('nav.user') }}</span>
        </div>
        <button type="button" class="btn btn-ghost w-full justify-start" @click="logout">
          <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 17l5-5-5-5" /><path d="M20 12H9" /><path d="M12 19H6a2 2 0 01-2-2V7a2 2 0 012-2h6" /></svg>
          {{ t('nav.logout') }}
        </button>
      </div>
    </aside>

    <!-- 主区 -->
    <div class="flex min-w-0 flex-1 flex-col">
      <header class="app-header flex shrink-0 flex-wrap items-center gap-3 border-b border-white/20 bg-transparent px-4 py-3 backdrop-blur-none md:px-6">
        <button type="button" class="btn-icon lg:hidden" :aria-label="t('nav.menu')" :aria-expanded="mobileOpen" @click="mobileOpen = !mobileOpen">
          <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
        </button>
        <div class="min-w-0 flex-1">
          <h1 class="truncate text-lg font-bold text-slate-900 md:text-xl">{{ title }}</h1>
          <p v-if="subtitle" class="truncate text-xs text-slate-500">{{ subtitle }}</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <slot name="actions"></slot>

          <!-- 语言切换 -->
          <button type="button" class="btn btn-soft btn-sm" :aria-label="t('nav.switchLanguage')" @click="switchLanguage">
            <span aria-hidden="true">文/A</span>
            <span>{{ currentLocale === 'zh' ? '中' : 'EN' }}</span>
          </button>

          <!-- 主题切换 -->
          <button type="button" class="btn-icon" :aria-label="theme === 'dark' ? t('nav.lightMode') : t('nav.darkMode')" :title="theme === 'dark' ? t('nav.lightMode') : t('nav.darkMode')" @click="switchTheme">
            <svg v-if="theme === 'dark'" class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>
            <svg v-else class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z" /></svg>
          </button>
        </div>
      </header>

      <main class="app-main min-h-0 flex-1" :class="flush ? 'overflow-hidden' : 'overflow-y-auto p-4 md:p-6'">
        <div :class="flush ? 'h-full' : 'mx-auto w-full max-w-[1600px]'">
          <slot></slot>
        </div>
      </main>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { brandState, currentTheme, getLocale, onThemeChange, setLocale, toggleTheme } from '../utils/theme.js'

defineProps({
  title: { type: String, default: '' },
  subtitle: { type: String, default: '' },
  flush: { type: Boolean, default: false }
})

const { t, locale } = useI18n()
const route = useRoute()
const router = useRouter()
const mobileOpen = ref(false)
const theme = ref(currentTheme())
const currentLocale = ref(getLocale())
const isAdmin = computed(() => localStorage.getItem('isAdmin') === 'true')

const icon = {
  dashboard: '<svg style="width:18px;height:18px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/></svg>',
  chat: '<svg style="width:18px;height:18px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 01-.9 3.8 8.5 8.5 0 01-7.6 4.7 8.4 8.4 0 01-3.8-.9L3 21l1.9-5.7A8.4 8.4 0 014 11.5a8.5 8.5 0 014.7-7.6 8.4 8.4 0 013.8-.9h.5a8.5 8.5 0 018 8v.5z"/></svg>',
  statistics: '<svg style="width:18px;height:18px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15v3"/><path d="M12 9v9"/><path d="M17 5v13"/></svg>',
  logs: '<svg style="width:18px;height:18px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/></svg>',
  diagnostics: '<svg style="width:18px;height:18px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 100 18 9 9 0 000-18z"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>',
  settings: '<svg style="width:18px;height:18px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/></svg>'
}

const navItems = [
  { path: '/', label: 'nav.dashboard', icon: icon.dashboard, adminOnly: true },
  { path: '/chat', label: 'nav.chat', icon: icon.chat, adminOnly: false },
  { path: '/statistics', label: 'nav.statistics', icon: icon.statistics, adminOnly: true },
  { path: '/logs', label: 'nav.logs', icon: icon.logs, adminOnly: true },
  { path: '/diagnostics', label: 'nav.diagnostics', icon: icon.diagnostics, adminOnly: true },
  { path: '/settings', label: 'nav.settings', icon: icon.settings, adminOnly: true }
]

const visibleNav = computed(() => navItems.filter(item => !item.adminOnly || isAdmin.value))
const isActive = (path) => (path === '/' ? route.path === '/' : route.path.startsWith(path))

const switchTheme = () => { theme.value = toggleTheme() }
const switchLanguage = () => {
  const next = currentLocale.value === 'zh' ? 'en' : 'zh'
  currentLocale.value = setLocale(next)
  locale.value = next
}

const onEsc = (event) => { if (event.key === 'Escape') mobileOpen.value = false }
watch(mobileOpen, (open) => {
  if (open) document.addEventListener('keydown', onEsc)
  else document.removeEventListener('keydown', onEsc)
})

let stopThemeWatch
onMounted(() => { stopThemeWatch = onThemeChange(next => { theme.value = next }) })
onBeforeUnmount(() => { stopThemeWatch?.(); document.removeEventListener('keydown', onEsc) })

const logout = () => {
  localStorage.removeItem('apiKey')
  localStorage.removeItem('isAdmin')
  router.push({ path: '/auth', replace: true })
}
</script>

<template>
  <AppShell :title="t('logs.title')" :subtitle="t('logs.subtitle')">
    <template #actions>
      <span class="badge" :class="autoRefresh ? 'badge-ok' : 'badge-muted'" aria-live="polite">
        <span class="h-1.5 w-1.5 rounded-full" :class="autoRefresh ? 'bg-emerald-500' : 'bg-slate-400'"></span>
        {{ autoRefresh ? t('logs.live') : t('logs.paused') }}
      </span>
      <button type="button" class="btn btn-primary" :disabled="loading" @click="loadLogs()">
        {{ loading ? t('logs.loading') : t('logs.refresh') }}
      </button>
      <button type="button" class="btn btn-soft" @click="downloadLogs">{{ t('logs.download') }}</button>
      <button type="button" class="btn btn-danger" @click="clearLogs">{{ t('logs.clear') }}</button>
    </template>

    <section class="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <button v-for="card in summaryCards" :key="card.key" type="button" class="metric-card text-left transition hover:-translate-y-0.5 hover:border-sky-200" :style="{ '--metric-glow': card.glow }" @click="applySummaryFilter(card.key)">
        <div class="relative z-[1] flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="h-2 w-2 rounded-full" :class="card.dot"></span>
            <span class="text-xs font-semibold text-slate-500">{{ card.label }}</span>
          </div>
          <span class="text-xs font-bold text-slate-500">{{ card.percent }}%</span>
        </div>
        <div class="relative z-[1] mt-1.5 text-2xl font-bold" :class="card.tone">{{ card.value }}</div>
        <div class="relative z-[1] mt-2 h-1 overflow-hidden rounded-full bg-slate-100">
          <div class="h-full rounded-full" :class="card.bar" :style="{ width: `${card.percent}%` }"></div>
        </div>
      </button>
    </section>

    <section class="panel mb-4 overflow-hidden">
      <div class="flex flex-col gap-3 border-b border-white/80 px-4 py-3 md:flex-row md:items-center md:justify-between md:px-5">
        <div>
          <h2 class="text-sm font-bold text-slate-800">{{ t('logs.filterTitle') }}</h2>
          <p class="mt-0.5 text-xs text-slate-400">{{ t('logs.filterHint') }}</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="btn btn-sm" :class="exceptionOnly ? 'btn-danger' : 'btn-soft'" @click="toggleExceptions">
            <span class="h-1.5 w-1.5 rounded-full bg-rose-500"></span>{{ t('logs.exceptionsOnly') }}
          </button>
          <button v-if="hasFilters" type="button" class="btn btn-ghost btn-sm" @click="resetFilters">{{ t('logs.resetFilters') }}</button>
        </div>
      </div>

      <div class="grid gap-3 px-4 py-4 md:grid-cols-2 xl:grid-cols-[150px_170px_minmax(220px,1fr)_180px_120px_150px] md:px-5">
        <div>
          <label class="field-label">{{ t('logs.level') }}</label>
          <select v-model="filters.level" class="field" @change="onFilterChange">
            <option value="">{{ t('logs.allLevels') }}</option>
            <option value="DEBUG">DEBUG</option><option value="INFO">INFO</option><option value="WARN">WARN</option><option value="ERROR">ERROR</option>
          </select>
        </div>
        <div>
          <label class="field-label">{{ t('logs.module') }}</label>
          <select v-model="filters.module" class="field" @change="loadLogs()">
            <option value="">{{ t('logs.allModules') }}</option>
            <option v-for="moduleName in modules" :key="moduleName" :value="moduleName">{{ moduleName }}</option>
          </select>
        </div>
        <div>
          <label class="field-label">{{ t('logs.keyword') }}</label>
          <div class="relative">
            <input v-model.trim="filters.search" class="field pr-20" :placeholder="t('logs.search')" @keyup.enter="loadLogs()" />
            <button type="button" class="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-lg bg-sky-50 px-3 py-1.5 text-xs font-bold text-sky-700 transition-colors hover:bg-sky-100" @click="loadLogs()">{{ t('logs.searchButton') }}</button>
          </div>
        </div>
        <div>
          <label class="field-label">{{ t('logs.requestId') }}</label>
          <input v-model.trim="filters.requestId" class="field font-mono text-xs" :placeholder="t('logs.requestIdPlaceholder')" @keyup.enter="loadLogs()" />
        </div>
        <div>
          <label class="field-label">{{ t('logs.displayCount') }}</label>
          <select v-model.number="filters.limit" class="field" @change="loadLogs()">
            <option v-for="limit in [100, 300, 500, 1000, 2000]" :key="limit" :value="limit">{{ limit }} {{ t('logs.itemsUnit') }}</option>
          </select>
        </div>
        <div>
          <label class="field-label">{{ t('logs.refreshMode') }}</label>
          <label class="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-white/90 bg-white/70 px-3.5 py-2.5 text-sm font-semibold text-slate-600 shadow-sm">
            <span>{{ t('logs.autoRefresh') }}</span>
            <input v-model="autoRefresh" type="checkbox" class="h-4 w-4 rounded accent-sky-600" />
          </label>
        </div>
      </div>
      <div class="flex flex-col gap-1 border-t border-white/70 bg-white/30 px-4 py-2.5 text-xs text-slate-400 sm:flex-row sm:items-center sm:justify-between md:px-5">
        <span>{{ t('logs.memoryHint', { capacity }) }}</span>
        <span v-if="updatedAt">{{ t('logs.updatedAt') }}?{{ updatedAt }}</span>
      </div>
    </section>

    <div v-if="notice" class="alert alert-ok mb-4" role="status" aria-live="polite">{{ notice }}</div>
    <div v-if="errorMessage" class="alert alert-bad mb-4" role="alert">{{ errorMessage }}</div>

    <section class="panel overflow-hidden">
      <div class="flex flex-col gap-2 border-b border-white/80 px-4 py-3 sm:flex-row sm:items-center sm:justify-between md:px-5">
        <div class="flex items-center gap-2">
          <h2 class="text-sm font-bold text-slate-800">{{ t('logs.streamTitle') }}</h2>
          <span class="badge badge-info">{{ t('logs.visibleCount', { count: displayEntries.length }) }}</span>
        </div>
        <div class="flex items-center gap-2 text-xs text-slate-400">
          <span v-if="loading" class="inline-flex items-center gap-1.5 text-sky-600"><span class="h-2 w-2 animate-pulse rounded-full bg-sky-500"></span>{{ t('logs.syncing') }}</span>
          <span v-else>{{ t('logs.newestFirst') }}</span>
        </div>
      </div>

      <StateBlock v-if="loading && entries.length === 0" type="loading" class="min-h-[280px]" :title="t('logs.loading')" />
      <StateBlock v-else-if="displayEntries.length === 0" type="empty" class="min-h-[280px]" :title="t('logs.empty')">
        <button v-if="hasFilters" type="button" class="btn btn-soft btn-sm" @click="resetFilters">{{ t('logs.resetFilters') }}</button>
      </StateBlock>
      <div v-else class="divide-y divide-white/80">
        <article v-for="entry in displayEntries" :key="entry.id" class="log-row px-4 py-3 md:px-5" :class="rowClass(entry.level)">
          <div class="flex flex-col gap-2 lg:flex-row lg:items-start lg:gap-3">
            <div class="flex shrink-0 items-center gap-2 lg:w-[19rem]">
              <span class="level-icon" :class="levelIconClass(entry.level)">{{ levelIcon(entry.level) }}</span>
              <time class="font-mono text-[11px] leading-6 text-slate-400">{{ entry.timestamp }}</time>
              <span class="badge w-[4.25rem] justify-center" :class="levelClass(entry.level)">{{ entry.level }}</span>
              <span v-if="entry.module" class="badge badge-muted min-w-0 max-w-[6rem] justify-center truncate" :title="entry.module">{{ entry.module }}</span>
              <button v-if="entry.requestId" type="button" class="badge badge-info shrink-0 font-mono" :title="t('logs.filterByRequestId')" @click="filterByRequestId(entry.requestId)">{{ entry.requestId }}</button>
            </div>
            <div class="min-w-0 flex-1">
              <p class="break-words text-sm leading-6 text-slate-700"><span v-if="entry.emoji" class="mr-1.5">{{ entry.emoji }}</span>{{ entry.message }}</p>
              <details v-if="entry.data !== null && entry.data !== undefined" class="mt-2 overflow-hidden rounded-xl border border-slate-200/80 bg-white/55">
                <summary class="cursor-pointer select-none px-3 py-2 text-xs font-bold text-sky-700 hover:bg-sky-50/70">{{ t('logs.data') }}</summary>
                <pre class="max-h-96 overflow-auto border-t border-slate-200/70 bg-white/65 p-3 text-xs leading-5 text-slate-600">{{ formatData(entry.data) }}</pre>
              </details>
            </div>
          </div>
        </article>
      </div>
    </section>
  </AppShell>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppShell from '../components/AppShell.vue'
import StateBlock from '../components/StateBlock.vue'

const { t } = useI18n()
const entries = ref([])
const modules = ref([])
const capacity = ref(2000)
const summary = ref({ DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 })
const total = ref(0)
const loading = ref(false)
const errorMessage = ref('')
const notice = ref('')
const updatedAt = ref('')
const autoRefresh = ref(true)
const exceptionOnly = ref(false)
const filters = reactive({ level: '', module: '', search: '', requestId: '', limit: 300 })
let refreshTimer = null
let searchTimer = null

const authHeaders = () => ({ Authorization: `Bearer ${localStorage.getItem('apiKey') || ''}` })
const queryString = () => {
  const params = new URLSearchParams()
  if (filters.level) params.set('level', filters.level)
  if (filters.module) params.set('module', filters.module)
  if (filters.search) params.set('search', filters.search)
  if (filters.requestId) params.set('requestId', filters.requestId)
  params.set('limit', String(filters.limit))
  return params.toString()
}

const displayEntries = computed(() => exceptionOnly.value ? entries.value.filter(entry => entry.level === 'WARN' || entry.level === 'ERROR') : entries.value)
const hasFilters = computed(() => Boolean(filters.level || filters.module || filters.search || filters.requestId || exceptionOnly.value))
const percentOfTotal = value => total.value > 0 ? Math.round((Number(value) || 0) / total.value * 100) : 0
const summaryCards = computed(() => [
  { key: 'total', label: t('logs.total'), value: total.value, percent: total.value ? 100 : 0, dot: 'bg-sky-500', bar: 'bg-sky-500', tone: 'text-sky-700', glow: 'rgba(14,165,233,.16)' },
  { key: 'INFO', label: `INFO / ${t('logs.info')}`, value: summary.value.INFO || 0, percent: percentOfTotal(summary.value.INFO), dot: 'bg-emerald-500', bar: 'bg-emerald-500', tone: 'text-emerald-700', glow: 'rgba(16,185,129,.15)' },
  { key: 'WARN', label: `WARN / ${t('logs.warn')}`, value: summary.value.WARN || 0, percent: percentOfTotal(summary.value.WARN), dot: 'bg-amber-500', bar: 'bg-amber-500', tone: 'text-amber-700', glow: 'rgba(245,158,11,.15)' },
  { key: 'ERROR', label: `ERROR / ${t('logs.error')}`, value: summary.value.ERROR || 0, percent: percentOfTotal(summary.value.ERROR), dot: 'bg-rose-500', bar: 'bg-rose-500', tone: 'text-rose-700', glow: 'rgba(244,63,94,.15)' },
  { key: 'DEBUG', label: `DEBUG / ${t('logs.debug')}`, value: summary.value.DEBUG || 0, percent: percentOfTotal(summary.value.DEBUG), dot: 'bg-slate-400', bar: 'bg-slate-400', tone: 'text-slate-700', glow: 'rgba(100,116,139,.13)' }
])

const responseError = async response => {
  try {
    const body = await response.json()
    return body.error || body.message || `${response.status} ${response.statusText}`
  } catch (_) {
    return `${response.status} ${response.statusText}`
  }
}

const loadLogs = async ({ quiet = false } = {}) => {
  if (loading.value) return
  loading.value = true
  if (!quiet) errorMessage.value = ''
  try {
    const response = await fetch(`/api/logs?${queryString()}`, { headers: authHeaders() })
    if (!response.ok) throw new Error(await responseError(response))
    const body = await response.json()
    entries.value = Array.isArray(body.entries) ? body.entries : []
    modules.value = Array.isArray(body.modules) ? body.modules : []
    summary.value = body.summary || { DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 }
    total.value = Number(body.total) || 0
    capacity.value = Number(body.capacity) || 2000
    updatedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false })
  } catch (error) {
    errorMessage.value = t('logs.loadFailed') + (error.message || t('logs.requestFailed'))
  } finally {
    loading.value = false
  }
}

const applySummaryFilter = key => {
  exceptionOnly.value = false
  filters.level = key === 'total' ? '' : key
  loadLogs()
}
const onFilterChange = () => { exceptionOnly.value = false; loadLogs() }
const filterByRequestId = (requestId) => {
  filters.requestId = requestId || ''
  exceptionOnly.value = false
  loadLogs()
}
const toggleExceptions = () => { exceptionOnly.value = !exceptionOnly.value; filters.level = ''; if (!entries.value.length) loadLogs() }
const resetFilters = () => {
  filters.level = ''
  filters.module = ''
  filters.search = ''
  filters.requestId = ''
  exceptionOnly.value = false
  loadLogs()
}

const clearLogs = async () => {
  if (!window.confirm(t('logs.clearConfirm'))) return
  errorMessage.value = ''
  notice.value = ''
  try {
    const response = await fetch('/api/logs', { method: 'DELETE', headers: authHeaders() })
    if (!response.ok) throw new Error(await responseError(response))
    const body = await response.json()
    notice.value = t('logs.clearSuccess', { count: body.cleared || 0 })
    await loadLogs({ quiet: true })
  } catch (error) {
    errorMessage.value = t('logs.clearFailed') + (error.message || t('logs.requestFailed'))
  }
}

const downloadLogs = async () => {
  errorMessage.value = ''
  try {
    const response = await fetch(`/api/logs/download?${queryString()}`, { headers: authHeaders() })
    if (!response.ok) throw new Error(await responseError(response))
    const blob = await response.blob()
    const disposition = response.headers.get('content-disposition') || ''
    const filename = disposition.match(/filename="([^"]+)"/)?.[1] || `qwen2api-logs-${Date.now()}.log`
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  } catch (error) {
    errorMessage.value = t('logs.downloadFailed') + (error.message || t('logs.requestFailed'))
  }
}

const formatData = data => { try { return JSON.stringify(data, null, 2) } catch (_) { return String(data) } }
const levelClass = level => ({ DEBUG: 'border-cyan-200 bg-cyan-50 text-cyan-700', INFO: 'border-emerald-200 bg-emerald-50 text-emerald-700', WARN: 'border-amber-200 bg-amber-50 text-amber-700', ERROR: 'border-rose-200 bg-rose-50 text-rose-700' }[level] || 'border-slate-200 bg-slate-100 text-slate-600')
const rowClass = level => ({ DEBUG: 'level-debug', INFO: 'level-info', WARN: 'level-warn', ERROR: 'level-error' }[level] || '')
const levelIcon = level => ({ DEBUG: 'D', INFO: 'I', WARN: '!', ERROR: '?' }[level] || '?')
const levelIconClass = level => ({ DEBUG: 'icon-debug', INFO: 'icon-info', WARN: 'icon-warn', ERROR: 'icon-error' }[level] || '')

const resetRefreshTimer = () => {
  if (refreshTimer) clearInterval(refreshTimer)
  refreshTimer = null
  if (autoRefresh.value) refreshTimer = setInterval(() => {
    if (document.visibilityState === 'visible') loadLogs({ quiet: true })
  }, 5000)
}
const handleVisibility = () => { if (document.visibilityState === 'visible' && autoRefresh.value) loadLogs({ quiet: true }) }

watch(autoRefresh, resetRefreshTimer)
watch(() => filters.search, () => {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => loadLogs(), 450)
})

onMounted(() => {
  loadLogs()
  resetRefreshTimer()
  document.addEventListener('visibilitychange', handleVisibility)
})
onBeforeUnmount(() => {
  if (refreshTimer) clearInterval(refreshTimer)
  if (searchTimer) clearTimeout(searchTimer)
  document.removeEventListener('visibilitychange', handleVisibility)
})
</script>

<style scoped>
pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.log-row { border-left: 3px solid transparent; background: rgba(255,255,255,.3); transition: background-color .15s ease; }
.log-row:hover { background: rgba(240,249,255,.68); }
.log-row.level-info { border-left-color: rgba(16,185,129,.55); }
.log-row.level-warn { border-left-color: rgba(245,158,11,.75); background: rgba(255,251,235,.36); }
.log-row.level-error { border-left-color: rgba(244,63,94,.75); background: rgba(255,241,242,.42); }
.log-row.level-debug { border-left-color: rgba(6,182,212,.5); }
.level-icon { display: inline-flex; width: 1.35rem; height: 1.35rem; flex: none; align-items: center; justify-content: center; border-radius: .45rem; font-size: .65rem; font-weight: 900; }
.icon-info { background: #d1fae5; color: #047857; }
.icon-warn { background: #fef3c7; color: #b45309; }
.icon-error { background: #ffe4e6; color: #be123c; }
.icon-debug { background: #cffafe; color: #0e7490; }

/* ===== 暗色适配 ===== */
[data-theme="dark"] .log-row { background: rgba(15, 23, 42, 0.35); }
[data-theme="dark"] .log-row:hover { background: rgba(30, 41, 59, 0.6); }
[data-theme="dark"] .icon-info { background: var(--ok-bg); color: var(--ok-fg); }
[data-theme="dark"] .icon-warn { background: var(--warn-bg); color: var(--warn-fg); }
[data-theme="dark"] .icon-error { background: var(--danger-bg); color: var(--danger-fg); }
[data-theme="dark"] .icon-debug { background: var(--info-bg); color: var(--info-fg); }
</style>

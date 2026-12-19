<template>
  <section class="panel overflow-hidden">
    <div class="border-b border-white/80 px-4 py-4 md:px-5">
      <div class="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <h2 class="panel-title">{{ t('stats.daily.title') }}</h2>
          <p class="panel-sub">{{ t('stats.daily.hint') }}</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <label class="text-xs font-semibold text-slate-500">{{ t('stats.daily.account') }}</label>
          <select v-model="selectedAccount" class="field min-w-[210px] py-2">
            <option value="all">{{ t('stats.daily.allAccounts') }}</option>
            <option v-for="account in accounts" :key="account.email" :value="account.email">{{ account.email }}</option>
          </select>
        </div>
      </div>

      <div class="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div v-for="item in insightCards" :key="item.key" class="daily-insight" :style="{ '--insight-color': item.color }">
          <span class="daily-insight-label">{{ item.label }}</span>
          <strong>{{ item.value }}</strong>
          <small>{{ item.note }}</small>
        </div>
      </div>
    </div>

    <div class="flex flex-col gap-3 border-b border-white/80 bg-white/35 px-4 py-3 sm:flex-row sm:items-center sm:justify-between md:px-5">
      <div class="flex flex-wrap items-center gap-2">
        <button type="button" class="daily-filter" :class="activeOnly ? 'is-active' : ''" @click="activeOnly = !activeOnly">
          <span class="h-2 w-2 rounded-full bg-emerald-500"></span>
          {{ t('stats.daily.activeOnly') }}
        </button>
        <span class="text-xs text-slate-400">{{ t('stats.daily.rowCount', { count: filteredRows.length }) }}</span>
      </div>
      <div class="flex items-center gap-2 text-xs text-slate-500">
        <span class="hidden sm:inline">{{ t('stats.daily.latestFirst') }}</span>
        <button v-if="filteredRows.length > defaultLimit" type="button" class="btn btn-soft btn-sm" @click="expanded = !expanded">
          {{ expanded ? t('stats.daily.collapse') : t('stats.daily.showAll') }}
        </button>
      </div>
    </div>

    <div v-if="visibleRows.length" class="overflow-x-auto">
      <table class="daily-table min-w-[820px] w-full">
        <thead>
          <tr>
            <th>{{ t('stats.daily.date') }}</th>
            <th>{{ t('stats.totals.chatInput') }}</th>
            <th>{{ t('stats.totals.chatOutput') }}</th>
            <th>{{ t('stats.totals.cliInput') }}</th>
            <th>{{ t('stats.totals.cliOutput') }}</th>
            <th>{{ t('stats.totals.cliCalls') }}</th>
            <th>{{ t('stats.daily.totalTokens') }}</th>
            <th class="w-36">{{ t('stats.daily.activity') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in visibleRows" :key="row.date" :class="row.date === today ? 'is-today' : ''">
            <td>
              <div class="flex items-center gap-2">
                <span class="date-dot" :class="row.totalTokens > 0 ? 'is-active' : ''"></span>
                <div>
                  <div class="font-semibold text-slate-800">{{ formatDate(row.date) }}</div>
                  <div class="text-xs text-slate-500">{{ formatWeekday(row.date) }}<span v-if="row.date === today" class="ml-1 text-sky-600">{{ t('stats.daily.today') }}</span></div>
                </div>
              </div>
            </td>
            <td class="number-cell text-blue-700">{{ formatNumber(row.chatInput) }}</td>
            <td class="number-cell text-emerald-700">{{ formatNumber(row.chatOutput) }}</td>
            <td class="number-cell text-indigo-700">{{ formatNumber(row.cliInput) }}</td>
            <td class="number-cell text-teal-700">{{ formatNumber(row.cliOutput) }}</td>
            <td class="number-cell text-amber-700">{{ formatNumber(row.cliCalls) }}</td>
            <td class="number-cell font-bold text-slate-900">{{ formatNumber(row.totalTokens) }}</td>
            <td>
              <div class="flex items-center gap-2">
                <div class="h-2 flex-1 overflow-hidden rounded-full bg-slate-100">
                  <div class="h-full rounded-full bg-gradient-to-r from-blue-500 via-sky-400 to-cyan-400" :style="{ width: `${activityWidth(row.totalTokens)}%` }"></div>
                </div>
                <span class="w-9 text-right text-xs font-semibold text-slate-500">{{ activityWidth(row.totalTokens) }}%</span>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-else class="flex min-h-[180px] flex-col items-center justify-center gap-2 px-5 text-center">
      <div class="flex h-12 w-12 items-center justify-center rounded-2xl bg-sky-50 text-xl text-sky-400">?</div>
      <p class="text-sm font-semibold text-slate-500">{{ t('stats.account.noData') }}</p>
      <button v-if="activeOnly" type="button" class="btn btn-soft btn-sm" @click="activeOnly = false">{{ t('stats.daily.showEmptyDays') }}</button>
    </div>
  </section>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps({
  daily: { type: Array, required: true },
  accounts: { type: Array, required: true },
  range: { type: Array, required: true },
  today: { type: String, default: '' }
})

const { t } = useI18n()
const selectedAccount = ref('all')
const activeOnly = ref(true)
const expanded = ref(false)
const defaultLimit = 14

const normalizeEntry = (date, entry = {}) => {
  const chat = entry.chat || {}
  const cli = entry.cli || {}
  const row = {
    date,
    chatInput: Number(chat.input) || 0,
    chatOutput: Number(chat.output) || 0,
    cliInput: Number(cli.input) || 0,
    cliOutput: Number(cli.output) || 0,
    cliCalls: Number(cli.calls) || 0
  }
  row.totalTokens = row.chatInput + row.chatOutput + row.cliInput + row.cliOutput
  return row
}

const rows = computed(() => {
  if (selectedAccount.value === 'all') {
    return props.daily.map(item => ({
      ...item,
      totalTokens: (Number(item.chatInput) || 0) + (Number(item.chatOutput) || 0) + (Number(item.cliInput) || 0) + (Number(item.cliOutput) || 0)
    }))
  }
  const account = props.accounts.find(item => item.email === selectedAccount.value)
  const history = account?.history || {}
  return props.range.map(date => normalizeEntry(date, history[date]))
})

const descendingRows = computed(() => [...rows.value].reverse())
const filteredRows = computed(() => activeOnly.value ? descendingRows.value.filter(row => row.totalTokens > 0 || row.cliCalls > 0) : descendingRows.value)
const visibleRows = computed(() => expanded.value ? filteredRows.value : filteredRows.value.slice(0, defaultLimit))
const activeRows = computed(() => rows.value.filter(row => row.totalTokens > 0 || row.cliCalls > 0))
const maxTokens = computed(() => Math.max(0, ...rows.value.map(row => row.totalTokens)))
const totalTokens = computed(() => rows.value.reduce((sum, row) => sum + row.totalTokens, 0))
const peakRow = computed(() => rows.value.reduce((peak, row) => row.totalTokens > (peak?.totalTokens || -1) ? row : peak, null))
const averageTokens = computed(() => activeRows.value.length ? Math.round(totalTokens.value / activeRows.value.length) : 0)

const insightCards = computed(() => [
  { key: 'active', label: t('stats.daily.activeDays'), value: activeRows.value.length, note: t('stats.daily.ofDays', { count: rows.value.length }), color: 'var(--chart-input)' },
  { key: 'average', label: t('stats.daily.average'), value: formatNumber(averageTokens.value), note: t('stats.daily.tokensPerDay'), color: 'var(--chart-output)' },
  { key: 'peak', label: t('stats.daily.peak'), value: formatNumber(peakRow.value?.totalTokens || 0), note: peakRow.value?.date ? formatDate(peakRow.value.date) : t('stats.daily.noPeak'), color: 'var(--info-fg)' },
  { key: 'total', label: t('stats.daily.periodTotal'), value: formatNumber(totalTokens.value), note: selectedAccount.value === 'all' ? t('stats.daily.allAccounts') : selectedAccount.value, color: 'var(--warn-fg)' }
])

const formatNumber = value => new Intl.NumberFormat('zh-CN').format(Number(value) || 0)
const parseDate = value => {
  const [year, month, day] = value.split('-').map(Number)
  return new Date(year, month - 1, day)
}
const formatDate = value => new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' }).format(parseDate(value))
const formatWeekday = value => new Intl.DateTimeFormat('zh-CN', { weekday: 'short' }).format(parseDate(value))
const activityWidth = value => maxTokens.value > 0 ? Math.max(value > 0 ? 4 : 0, Math.round(value / maxTokens.value * 100)) : 0

watch(selectedAccount, () => { expanded.value = false })
watch(activeOnly, () => { expanded.value = false })
</script>

<style scoped>
.daily-insight {
  position: relative;
  display: flex;
  min-height: 94px;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.88);
  border-radius: 1rem;
  padding: 0.9rem 1rem;
  background: rgba(255, 255, 255, 0.6);
  box-shadow: 0 10px 25px rgba(15, 74, 126, 0.07);
}
.daily-insight::after {
  content: '';
  position: absolute;
  right: -1.5rem;
  top: -2rem;
  width: 5rem;
  height: 5rem;
  border-radius: 999px;
  background: color-mix(in srgb, var(--insight-color) 18%, transparent);
}
.daily-insight-label { color: var(--text-muted); font-size: 0.75rem; font-weight: 700; }
.daily-insight strong { position: relative; z-index: 1; margin-top: 0.2rem; color: var(--text-strong); font-size: 1.35rem; line-height: 1.4; }
.daily-insight small { margin-top: auto; overflow: hidden; color: var(--text-subtle); font-size: 0.75rem; text-overflow: ellipsis; white-space: nowrap; }
.daily-filter { display: inline-flex; align-items: center; gap: 0.45rem; border: 1px solid var(--border); border-radius: 0.65rem; padding: 0.45rem 0.7rem; background: var(--surface); color: var(--text-muted); font-size: .75rem; font-weight: 700; }
.daily-filter.is-active { border-color: var(--info-border); background: var(--info-bg); color: var(--info-fg); }
.daily-table th { position: sticky; top: 0; z-index: 1; border-bottom: 1px solid var(--border); background: var(--surface-raised); padding: .75rem 1rem; text-align: left; color: var(--text-muted); font-size: .75rem; font-weight: 800; letter-spacing: .04em; white-space: nowrap; }
.daily-table td { border-bottom: 1px solid var(--border-soft); padding: .72rem 1rem; font-size: .78rem; }
.daily-table tbody tr { transition: background-color .15s ease; }
.daily-table tbody tr:hover { background: var(--surface-soft); }
.daily-table tbody tr.is-today { background: var(--surface-soft); }
.daily-table tbody tr:last-child td { border-bottom: 0; }
.number-cell { font-variant-numeric: tabular-nums; white-space: nowrap; }
.date-dot { width: .48rem; height: .48rem; flex: none; border-radius: 999px; background: var(--muted-fg); }
.date-dot.is-active { background: var(--chart-input); box-shadow: 0 0 0 4px rgba(56, 189, 248, .13); }

/* 暗色适配 */
[data-theme="dark"] .daily-insight { border-color: var(--border); background: var(--surface-soft); box-shadow: var(--shadow); }
</style>

<template>
  <AppShell :title="t('stats.title')" :subtitle="t('stats.subtitle')">
    <template #actions>
      <div class="flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-200 bg-white/70 p-1">
        <button v-for="opt in periodOptions"
                :key="opt.value"
                type="button"
                class="rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors"
                :class="period === opt.value ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-600 hover:bg-indigo-50 hover:text-indigo-700'"
                @click="period = opt.value">
          {{ opt.label }}
        </button>
      </div>
      <div class="flex items-center gap-1.5">
        <button type="button" class="btn btn-soft btn-sm" @click="exportCsv">{{ t('stats.export.csv') }}</button>
        <button type="button" class="btn btn-soft btn-sm" @click="exportJson">{{ t('stats.export.json') }}</button>
      </div>
    </template>

    <StateBlock v-if="loading" type="loading" class="min-h-[320px]" :title="t('stats.loading')" />
    <StateBlock v-else-if="loadError" type="error" class="min-h-[320px]" :title="loadError" retryable :retry-text="t('common.retry')" @retry="loadStats" />

    <div v-else class="space-y-5">
      <StatsTotals :totals="aggregateTotals" :daily="aggregateDaily" />

      <!-- 按通道汇总 -->
      <section class="panel panel-pad">
        <div class="panel-hd">
          <div>
            <h2 class="panel-title">{{ t('stats.byChannel.title') }}</h2>
            <p class="panel-sub">{{ t('stats.byChannel.hint') }}</p>
          </div>
        </div>
        <div class="overflow-x-auto">
          <table class="daily-table min-w-[640px] w-full">
            <thead>
              <tr>
                <th>{{ t('stats.byChannel.channel') }}</th>
                <th>{{ t('stats.totals.chatInput') }}</th>
                <th>{{ t('stats.totals.chatOutput') }}</th>
                <th>{{ t('stats.totals.cliInput') }}</th>
                <th>{{ t('stats.totals.cliOutput') }}</th>
                <th>{{ t('stats.byChannel.totalTokens') }}</th>
                <th>{{ t('stats.byChannel.share') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in channelRows" :key="row.channel">
                <td class="font-semibold text-slate-800">{{ row.channel }}</td>
                <td class="number-cell text-blue-700">{{ formatNumber(row.chatInput) }}</td>
                <td class="number-cell text-emerald-700">{{ formatNumber(row.chatOutput) }}</td>
                <td class="number-cell text-indigo-700">{{ formatNumber(row.cliInput) }}</td>
                <td class="number-cell text-teal-700">{{ formatNumber(row.cliOutput) }}</td>
                <td class="number-cell font-bold text-slate-900">{{ formatNumber(row.totalTokens) }}</td>
                <td class="number-cell text-slate-600">{{ row.share }}%</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 用量台账：按 Key / 模型 / 通道 -->
      <section class="panel panel-pad">
        <div class="panel-hd">
          <div>
            <h2 class="panel-title">{{ t('stats.ledger.title') }}</h2>
            <p class="panel-sub">{{ t('stats.ledger.hint') }}</p>
          </div>
          <div class="flex gap-1 rounded-xl border border-slate-200 bg-white/70 p-1">
            <button v-for="opt in ledgerGroups" :key="opt.value" type="button"
                    class="rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors"
                    :class="ledgerGroup === opt.value ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-500 hover:text-indigo-600'"
                    @click="ledgerGroup = opt.value">{{ opt.label }}</button>
          </div>
        </div>
        <div class="overflow-x-auto">
          <table class="daily-table min-w-[640px] w-full">
            <thead>
              <tr>
                <th>{{ t('stats.ledger.dimension') }}</th>
                <th>{{ t('stats.totals.chatInput') }}</th>
                <th>{{ t('stats.totals.chatOutput') }}</th>
                <th>{{ t('stats.ledger.calls') }}</th>
                <th>{{ t('stats.byChannel.totalTokens') }}</th>
                <th>{{ t('stats.byChannel.share') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in ledgerRows" :key="row.key">
                <td class="font-semibold text-slate-800">{{ row.key }}</td>
                <td class="number-cell text-blue-700">{{ formatNumber(row.input) }}</td>
                <td class="number-cell text-emerald-700">{{ formatNumber(row.output) }}</td>
                <td class="number-cell text-amber-700">{{ formatNumber(row.calls) }}</td>
                <td class="number-cell font-bold text-slate-900">{{ formatNumber(row.totalTokens) }}</td>
                <td class="number-cell text-slate-600">{{ row.share }}%</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="!ledgerRows.length" class="px-2 py-6 text-center text-sm text-slate-400">{{ t('stats.ledger.empty') }}</div>
      </section>

      <StatsDailyDetail
        :daily="aggregateDaily"
        :accounts="accounts"
        :range="dateRange"
        :today="serverToday"
      />

      <section>
        <h2 class="section-title mb-3">{{ t('stats.account.label') }}</h2>
        <StateBlock v-if="accounts.length === 0" type="empty" class="min-h-[160px]" :title="t('stats.account.noData')" />
        <div v-else class="grid gap-4" :class="accounts.length > 1 ? 'grid-cols-1 xl:grid-cols-2' : 'grid-cols-1'">
          <StatsAccountCard v-for="acc in accounts" :key="acc.email" :account="acc" :range="dateRange" />
        </div>
      </section>
    </div>
  </AppShell>
</template>

<script setup>
import { ref, computed, onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import axios from 'axios'
import AppShell from '../components/AppShell.vue'
import StateBlock from '../components/StateBlock.vue'
import StatsTotals from '../components/StatsTotals.vue'
import StatsDailyDetail from '../components/StatsDailyDetail.vue'
import StatsAccountCard from '../components/StatsAccountCard.vue'
import { useToast } from '../composables/useToast.js'

const { t } = useI18n()
const { success: toastSuccess, warning: toastWarning, error: toastError, info: toastInfo } = useToast()
const showToast = (message, type = 'success') => {
  if (type === 'error') return toastError(message)
  if (type === 'warning') return toastWarning(message)
  if (type === 'info') return toastInfo(message)
  return toastSuccess(message)
}

const loading = ref(true)
const loadError = ref('')
const accounts = ref([])
// Server-side date — anchor for every period range. Paired with the
// _getYesterdayKey helper used by the archival routine; do not switch this
// to new Date() in the browser — differing browser/container TZs would
// shift month boundaries.
const serverToday = ref(new Date().toISOString().slice(0, 10))

const period = ref('currentMonth')
const periodOptions = computed(() => [
  { value: 'currentMonth', label: t('stats.filter.currentMonth') },
  { value: 'prevMonth', label: t('stats.filter.prevMonth') },
  { value: 'last90', label: t('stats.filter.last90') }
])

// Parse YYYY-MM-DD as a local date.
function parseDateKey(key) {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d)
}
function formatDateKey(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}
function daysInMonth(year, monthIndex0) {
  return new Date(year, monthIndex0 + 1, 0).getDate()
}

// dateRange — array of YYYY-MM-DD keys in chronological order, anchored to serverToday.
const dateRange = computed(() => {
  const today = parseDateKey(serverToday.value)
  const result = []
  if (period.value === 'last90') {
    for (let i = 89; i >= 0; i--) {
      const d = new Date(today)
      d.setDate(d.getDate() - i)
      result.push(formatDateKey(d))
    }
  } else if (period.value === 'currentMonth') {
    const year = today.getFullYear()
    const m0 = today.getMonth()
    const last = daysInMonth(year, m0)
    for (let day = 1; day <= last; day++) {
      result.push(formatDateKey(new Date(year, m0, day)))
    }
  } else if (period.value === 'prevMonth') {
    const prev = new Date(today.getFullYear(), today.getMonth() - 1, 1)
    const year = prev.getFullYear()
    const m0 = prev.getMonth()
    const last = daysInMonth(year, m0)
    for (let day = 1; day <= last; day++) {
      result.push(formatDateKey(new Date(year, m0, day)))
    }
  }
  return result
})

// Daily aggregate across all accounts — feeds the summary bar chart.
const aggregateDaily = computed(() => dateRange.value.map(date => {
  let chatInput = 0, chatOutput = 0, cliInput = 0, cliOutput = 0, cliCalls = 0
  for (const acc of accounts.value) {
    const entry = (acc.history || {})[date]
    if (!entry) continue
    const chat = entry.chat || {}
    const cli = entry.cli || {}
    chatInput += Number(chat.input) || 0
    chatOutput += Number(chat.output) || 0
    cliInput += Number(cli.input) || 0
    cliOutput += Number(cli.output) || 0
    cliCalls += Number(cli.calls) || 0
  }
  return { date, chatInput, chatOutput, cliInput, cliOutput, cliCalls }
}))

const aggregateTotals = computed(() => aggregateDaily.value.reduce((acc, d) => ({
  chatInput: acc.chatInput + d.chatInput,
  chatOutput: acc.chatOutput + d.chatOutput,
  cliInput: acc.cliInput + d.cliInput,
  cliOutput: acc.cliOutput + d.cliOutput,
  cliCalls: acc.cliCalls + d.cliCalls
}), { chatInput: 0, chatOutput: 0, cliInput: 0, cliOutput: 0, cliCalls: 0 }))

// 账号 email 前缀 → 通道：qwen 账号没有前缀；其他通道伪账号形如 kimi:xxx / minimax:xxx / zai:xxx / miora:xxx
const channelOfAccount = (email) => {
  const raw = String(email || '')
  const idx = raw.indexOf(':')
  if (idx <= 0) return 'qwen'
  const prefix = raw.slice(0, idx).toLowerCase()
  return ['qwen', 'kimi', 'minimax', 'zai', 'miora'].includes(prefix) ? prefix : 'qwen'
}

const channelRows = computed(() => {
  const map = new Map()
  for (const acc of accounts.value) {
    const channel = channelOfAccount(acc.email)
    if (!map.has(channel)) map.set(channel, { channel, chatInput: 0, chatOutput: 0, cliInput: 0, cliOutput: 0 })
    const row = map.get(channel)
    for (const date of dateRange.value) {
      const entry = (acc.history || {})[date]
      if (!entry) continue
      row.chatInput += Number(entry.chat?.input) || 0
      row.chatOutput += Number(entry.chat?.output) || 0
      row.cliInput += Number(entry.cli?.input) || 0
      row.cliOutput += Number(entry.cli?.output) || 0
    }
  }
  const rows = [...map.values()].map(row => ({
    ...row,
    totalTokens: row.chatInput + row.chatOutput + row.cliInput + row.cliOutput
  }))
  const grandTotal = rows.reduce((sum, row) => sum + row.totalTokens, 0)
  return rows
    .map(row => ({ ...row, share: grandTotal > 0 ? Math.round(row.totalTokens / grandTotal * 1000) / 10 : 0 }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
})

const formatNumber = value => new Intl.NumberFormat('zh-CN').format(Number(value) || 0)

// ===== 用量台账（按 Key / 模型 / 通道） =====
const ledgerGroup = ref('channel')
const ledgerRows = ref([])
const ledgerGroups = computed(() => [
  { value: 'channel', label: t('stats.ledger.byChannel') },
  { value: 'model', label: t('stats.ledger.byModel') },
  { value: 'key', label: t('stats.ledger.byKey') }
])

const loadLedger = async () => {
  try {
    const range = dateRange.value
    const from = range[0]
    const to = range[range.length - 1]
    const res = await axios.get('/api/stats/breakdown', {
      params: { from, to, groupBy: ledgerGroup.value },
      headers: { Authorization: localStorage.getItem('apiKey') || '' }
    })
    ledgerRows.value = res.data?.rows || []
  } catch (error) {
    ledgerRows.value = []
  }
}

watch(ledgerGroup, loadLedger)
watch(dateRange, loadLedger)

// 导出：把当前时间段的按账号/按日数据下载为 CSV 或 JSON
const downloadFile = (content, filename, mime) => {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  setTimeout(() => { document.body.removeChild(link); URL.revokeObjectURL(url) }, 100)
}

const exportRows = () => {
  const rows = []
  for (const acc of accounts.value) {
    const channel = channelOfAccount(acc.email)
    for (const date of dateRange.value) {
      const entry = (acc.history || {})[date]
      if (!entry) continue
      const chat = entry.chat || {}
      const cli = entry.cli || {}
      const chatInput = Number(chat.input) || 0
      const chatOutput = Number(chat.output) || 0
      const cliInput = Number(cli.input) || 0
      const cliOutput = Number(cli.output) || 0
      const cliCalls = Number(cli.calls) || 0
      if (!chatInput && !chatOutput && !cliInput && !cliOutput && !cliCalls) continue
      rows.push({ date, account: acc.email, channel, chatInput, chatOutput, cliInput, cliOutput, cliCalls })
    }
  }
  return rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

const exportCsv = () => {
  const rows = exportRows()
  const header = ['date', 'account', 'channel', 'chat_input', 'chat_output', 'cli_input', 'cli_output', 'cli_calls']
  const escape = value => {
    const text = String(value ?? '')
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  const lines = [header.join(',')]
  for (const row of rows) {
    lines.push([row.date, row.account, row.channel, row.chatInput, row.chatOutput, row.cliInput, row.cliOutput, row.cliCalls].map(escape).join(','))
  }
  const filename = `qwen2api-stats-${period.value}-${serverToday.value}.csv`
  downloadFile(`\uFEFF${lines.join('\n')}\n`, filename, 'text/csv;charset=utf-8')
  showToast(t('stats.export.success'))
}

const exportJson = () => {
  const payload = {
    exportedAt: new Date().toISOString(),
    period: period.value,
    today: serverToday.value,
    range: dateRange.value,
    totals: aggregateTotals.value,
    channels: channelRows.value,
    rows: exportRows()
  }
  const filename = `qwen2api-stats-${period.value}-${serverToday.value}.json`
  downloadFile(JSON.stringify(payload, null, 2), filename, 'application/json;charset=utf-8')
  showToast(t('stats.export.success'))
}

// Strictly validate `today` before using it to build dateRange — without this,
// a malformed '2026-13-99' would slip through new Date(y, m-1, d) (JS would
// roll the date over) and the UI would render the wrong window.
const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/

const loadStats = async () => {
  loading.value = true
  loadError.value = ''
  try {
    const response = await axios.get('/api/statsHistory', {
      headers: { Authorization: localStorage.getItem('apiKey') || '' }
    })
    const apiToday = response.data?.today
    if (typeof apiToday === 'string' && DATE_KEY_REGEX.test(apiToday)) {
      serverToday.value = apiToday
    }
    accounts.value = response.data?.accounts || []
    await loadLedger()
  } catch (error) {
    console.error('Failed to load statsHistory', error)
    loadError.value = t('stats.loadFailed') + (error?.message || '')
    showToast(t('stats.loadFailed') + (error?.message || ''), 'error')
  } finally {
    loading.value = false
  }
}

onMounted(loadStats)
</script>

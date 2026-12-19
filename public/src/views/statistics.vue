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
    </template>

    <StateBlock v-if="loading" type="loading" class="min-h-[320px]" :title="t('stats.loading')" />
    <StateBlock v-else-if="loadError" type="error" class="min-h-[320px]" :title="loadError" retryable :retry-text="t('common.retry')" @retry="loadStats" />

    <div v-else class="space-y-5">
      <StatsTotals :totals="aggregateTotals" :daily="aggregateDaily" />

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
import { ref, computed, onMounted } from 'vue'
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

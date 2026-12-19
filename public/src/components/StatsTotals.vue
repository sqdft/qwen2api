<template>
  <section class="panel panel-pad">
    <div class="panel-hd">
      <div>
        <h2 class="panel-title">{{ t('stats.totals.label') }}</h2>
        <p class="panel-sub">{{ t('stats.totals.hint') }}</p>
      </div>
    </div>

    <div class="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <div v-for="item in cards" :key="item.key" class="metric-card" :style="{ '--metric-glow': item.glow }">
        <div class="relative z-[1] flex items-center gap-2">
          <span class="h-2 w-2 rounded-full" :class="item.dot"></span>
          <div class="stat-label">{{ item.label }}</div>
        </div>
        <div class="stat-value relative z-[1]" :class="item.tone" :title="String(item.raw)">{{ item.value }}</div>
        <div class="relative z-[1] mt-1 text-xs text-slate-500">{{ t('stats.totals.exact') }} {{ formatNumber(item.raw) }}</div>
      </div>
    </div>

    <div class="mb-3 flex items-end justify-between gap-3">
      <div>
        <h3 class="text-sm font-bold text-slate-800">{{ t('stats.chart.dailyTrend') }}</h3>
        <p class="mt-0.5 text-xs text-slate-400">{{ t('stats.chart.dailyTrendHint') }}</p>
      </div>
      <span class="badge badge-info">{{ t('stats.chart.byDay') }}</span>
    </div>

    <div v-if="hasData" class="h-64 rounded-2xl border border-white/80 bg-white/45 p-3 md:h-72">
      <StatsBarChart
        :labels="labels"
        :inputs="inputs"
        :outputs="outputs"
        :input-label="t('stats.chart.input')"
        :output-label="t('stats.chart.output')"
      />
    </div>
    <div v-else class="flex min-h-[140px] items-center justify-center text-sm text-slate-400">{{ t('stats.account.noData') }}</div>
  </section>
</template>

<script setup>
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import StatsBarChart from './StatsBarChart.vue'
import { formatCompact } from '../utils/format.js'

const props = defineProps({
  totals: { type: Object, required: true },
  daily: { type: Array, required: true } // [{ date, chatInput, chatOutput, cliInput, cliOutput, cliCalls }]
})

const { t } = useI18n()

const fmtUnits = computed(() => ({
  unitK: t('dash.acct.unitK'),
  unitM: t('dash.acct.unitM')
}))

const cards = computed(() => [
  { key: 'chatInput', label: t('stats.totals.chatInput'), raw: props.totals.chatInput, value: formatCompact(props.totals.chatInput, fmtUnits.value), tone: 'text-blue-700', dot: 'bg-blue-500', glow: 'rgba(59, 130, 246, .16)' },
  { key: 'chatOutput', label: t('stats.totals.chatOutput'), raw: props.totals.chatOutput, value: formatCompact(props.totals.chatOutput, fmtUnits.value), tone: 'text-emerald-700', dot: 'bg-emerald-500', glow: 'rgba(16, 185, 129, .15)' },
  { key: 'cliInput', label: t('stats.totals.cliInput'), raw: props.totals.cliInput, value: formatCompact(props.totals.cliInput, fmtUnits.value), tone: 'text-indigo-700', dot: 'bg-indigo-500', glow: 'rgba(99, 102, 241, .15)' },
  { key: 'cliOutput', label: t('stats.totals.cliOutput'), raw: props.totals.cliOutput, value: formatCompact(props.totals.cliOutput, fmtUnits.value), tone: 'text-teal-700', dot: 'bg-teal-500', glow: 'rgba(20, 184, 166, .15)' },
  { key: 'cliCalls', label: t('stats.totals.cliCalls'), raw: props.totals.cliCalls, value: formatCompact(props.totals.cliCalls, fmtUnits.value), tone: 'text-amber-700', dot: 'bg-amber-500', glow: 'rgba(245, 158, 11, .15)' }
])

const labels = computed(() => props.daily.map(d => d.date))
const inputs = computed(() => props.daily.map(d => (d.chatInput || 0) + (d.cliInput || 0)))
const outputs = computed(() => props.daily.map(d => (d.chatOutput || 0) + (d.cliOutput || 0)))

const formatNumber = value => new Intl.NumberFormat('zh-CN').format(Number(value) || 0)

const hasData = computed(() => inputs.value.some(v => v > 0) || outputs.value.some(v => v > 0))
</script>

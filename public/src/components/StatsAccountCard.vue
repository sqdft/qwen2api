<template>
  <article class="panel panel-pad">
    <div class="mb-3 flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
      <div class="min-w-0 flex-1 truncate text-sm font-bold text-slate-900" :title="account.email">{{ account.email }}</div>
      <div class="flex shrink-0 flex-wrap gap-1.5">
        <span v-for="chip in chips" :key="chip.key" class="badge" :class="chip.tone" :title="String(chip.raw)">
          {{ chip.label }} {{ chip.value }}
        </span>
      </div>
    </div>

    <div v-if="hasData" class="grid grid-cols-1 gap-3 md:grid-cols-2">
      <div class="rounded-xl border border-slate-200/80 bg-white/70 p-3">
        <div class="mb-1 text-xs font-semibold text-slate-500">{{ t('stats.chart.input') }}</div>
        <SvgSparkline :values="inputs" :color="palette.input" />
      </div>
      <div class="rounded-xl border border-slate-200/80 bg-white/70 p-3">
        <div class="mb-1 text-xs font-semibold text-slate-500">{{ t('stats.chart.output') }}</div>
        <SvgSparkline :values="outputs" :color="palette.output" />
      </div>
    </div>
    <div v-else class="flex min-h-[80px] items-center justify-center text-sm text-slate-400">{{ t('stats.account.noData') }}</div>
  </article>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import SvgSparkline from './SvgSparkline.vue'
import { formatCompact } from '../utils/format.js'
import { chartPalette, onThemeChange } from '../utils/theme.js'

// 主题切换时刷新 sparkline 取色（色值来自 style.css 的 token）
const themeTick = ref(0)
const stopThemeWatch = onThemeChange(() => { themeTick.value += 1 })
onBeforeUnmount(() => stopThemeWatch?.())
const palette = computed(() => {
  themeTick.value
  return chartPalette()
})

const props = defineProps({
  account: { type: Object, required: true }, // { email, history }
  range: { type: Array, required: true }     // ['YYYY-MM-DD', ...] in chronological order
})

const { t } = useI18n()

const fmtUnits = computed(() => ({
  unitK: t('dash.acct.unitK'),
  unitM: t('dash.acct.unitM')
}))

const days = computed(() => {
  const history = props.account.history || {}
  return props.range.map(date => {
    const entry = history[date] || { chat: {}, cli: {} }
    const chat = entry.chat || {}
    const cli = entry.cli || {}
    return {
      date,
      chatInput: Number(chat.input) || 0,
      chatOutput: Number(chat.output) || 0,
      cliInput: Number(cli.input) || 0,
      cliOutput: Number(cli.output) || 0,
      cliCalls: Number(cli.calls) || 0
    }
  })
})

const totals = computed(() => days.value.reduce((acc, d) => ({
  chatInput: acc.chatInput + d.chatInput,
  chatOutput: acc.chatOutput + d.chatOutput,
  cliInput: acc.cliInput + d.cliInput,
  cliOutput: acc.cliOutput + d.cliOutput,
  cliCalls: acc.cliCalls + d.cliCalls
}), { chatInput: 0, chatOutput: 0, cliInput: 0, cliOutput: 0, cliCalls: 0 }))

const chips = computed(() => [
  { key: 'chatInput', label: t('stats.totals.chatInput'), raw: totals.value.chatInput, value: formatCompact(totals.value.chatInput, fmtUnits.value), tone: 'badge-info' },
  { key: 'chatOutput', label: t('stats.totals.chatOutput'), raw: totals.value.chatOutput, value: formatCompact(totals.value.chatOutput, fmtUnits.value), tone: 'badge-ok' },
  { key: 'cliInput', label: t('stats.totals.cliInput'), raw: totals.value.cliInput, value: formatCompact(totals.value.cliInput, fmtUnits.value), tone: 'badge-info' },
  { key: 'cliOutput', label: t('stats.totals.cliOutput'), raw: totals.value.cliOutput, value: formatCompact(totals.value.cliOutput, fmtUnits.value), tone: 'badge-ok' },
  { key: 'cliCalls', label: t('stats.totals.cliCalls'), raw: totals.value.cliCalls, value: formatCompact(totals.value.cliCalls, fmtUnits.value), tone: 'badge-warn' }
])

const inputs = computed(() => days.value.map(d => d.chatInput + d.cliInput))
const outputs = computed(() => days.value.map(d => d.chatOutput + d.cliOutput))

const hasData = computed(() => inputs.value.some(v => v > 0) || outputs.value.some(v => v > 0))
</script>

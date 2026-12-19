<template>
  <Bar :data="chartData" :options="chartOptions" />
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { Bar } from 'vue-chartjs'
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  BarElement,
  Tooltip,
  Legend
} from 'chart.js'
import { chartPalette, onThemeChange } from '../utils/theme.js'

ChartJS.register(CategoryScale, LinearScale, BarElement, Tooltip, Legend)

const props = defineProps({
  labels: { type: Array, required: true },
  inputs: { type: Array, required: true },
  outputs: { type: Array, required: true },
  inputLabel: { type: String, default: 'Input' },
  outputLabel: { type: String, default: 'Output' }
})

// 主题切换时重算配色（色值统一来自 style.css 的 token）
const themeTick = ref(0)
const stopThemeWatch = onThemeChange(() => { themeTick.value += 1 })
onBeforeUnmount(() => stopThemeWatch?.())

const palette = computed(() => {
  themeTick.value
  return chartPalette()
})

const withAlpha = (color, alpha) => {
  const value = String(color || '').trim()
  if (value.startsWith('#')) {
    const hex = value.slice(1)
    const full = hex.length === 3 ? hex.split('').map(char => char + char).join('') : hex
    const num = parseInt(full, 16)
    if (!Number.isNaN(num)) {
      return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`
    }
    return value
  }
  if (value.startsWith('rgb(') && value.endsWith(')')) {
    return `rgba(${value.slice(4, -1)}, ${alpha})`
  }
  return value
}

const chartData = computed(() => {
  const colors = palette.value
  return {
    labels: props.labels,
    datasets: [
      {
        label: props.inputLabel,
        data: props.inputs,
        backgroundColor: withAlpha(colors.input, 0.72),
        borderColor: colors.input,
        borderWidth: 0,
        borderRadius: 5,
        maxBarThickness: 18
      },
      {
        label: props.outputLabel,
        data: props.outputs,
        backgroundColor: withAlpha(colors.output, 0.72),
        borderColor: colors.output,
        borderWidth: 0,
        borderRadius: 5,
        maxBarThickness: 18
      }
    ]
  }
})

const chartOptions = computed(() => {
  const colors = palette.value
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: {
        position: 'top',
        align: 'end',
        labels: { usePointStyle: true, pointStyle: 'circle', boxWidth: 7, boxHeight: 7, color: colors.tick, font: { size: 11, weight: 600 } }
      },
      tooltip: {
        mode: 'index',
        intersect: false,
        backgroundColor: colors.tooltipBg,
        titleColor: colors.tooltipText,
        bodyColor: colors.tooltipText,
        padding: 12,
        cornerRadius: 10,
        displayColors: true
      }
    },
    scales: {
      x: {
        stacked: false,
        grid: { display: false },
        border: { display: false },
        ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 12, color: colors.tick, font: { size: 11 } }
      },
      y: {
        stacked: false,
        beginAtZero: true,
        border: { display: false },
        grid: { color: colors.grid },
        ticks: { color: colors.tick, font: { size: 11 } }
      }
    }
  }
})
</script>

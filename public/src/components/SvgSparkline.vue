<template>
  <svg
    :viewBox="`0 0 ${width} ${height}`"
    preserveAspectRatio="none"
    class="block w-full"
    :style="{ height: height + 'px' }"
    :role="label ? 'img' : undefined"
    :aria-label="label || undefined"
    :aria-hidden="label ? undefined : 'true'"
  >
    <title v-if="label">{{ label }}</title>
    <polyline
      v-if="points"
      :points="points"
      fill="none"
      :stroke="stroke"
      stroke-width="1.5"
      stroke-linejoin="round"
      stroke-linecap="round"
    />
  </svg>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { chartPalette, onThemeChange } from '../utils/theme.js'

const props = defineProps({
  values: { type: Array, required: true },
  color: { type: String, default: '' },
  height: { type: Number, default: 30 },
  label: { type: String, default: '' }
})

const width = 100

// 主题切换时刷新默认取色（色值来自 style.css 的 token）
const themeTick = ref(0)
const stopThemeWatch = onThemeChange(() => { themeTick.value += 1 })
onBeforeUnmount(() => stopThemeWatch?.())

const stroke = computed(() => {
  themeTick.value
  return props.color || chartPalette().input
})

// Polyline built from normalized values. Skip when all zero or fewer than two points.
const points = computed(() => {
  const vals = Array.isArray(props.values) ? props.values : []
  if (vals.length < 2) return ''
  const max = Math.max(...vals)
  if (max <= 0) return ''
  const step = width / (vals.length - 1)
  return vals
    .map((v, i) => {
      const x = i * step
      const y = props.height - (Number(v) || 0) / max * props.height
      return `${x.toFixed(2)},${y.toFixed(2)}`
    })
    .join(' ')
})
</script>

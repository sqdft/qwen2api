<template>
  <div class="panel state-box" :role="role" :aria-live="ariaLive" :aria-busy="type === 'loading'">
    <template v-if="type === 'loading'">
      <div class="w-full max-w-md space-y-2.5" aria-hidden="true">
        <div class="skeleton h-3 w-1/3"></div>
        <div class="skeleton h-3 w-full"></div>
        <div class="skeleton h-3 w-5/6"></div>
        <div class="skeleton h-3 w-2/3"></div>
      </div>
      <p class="state-title">{{ title || '加载中…' }}</p>
      <p v-if="description" class="state-desc">{{ description }}</p>
    </template>

    <template v-else>
      <div class="state-icon" aria-hidden="true">{{ icon || iconOf(type) }}</div>
      <p class="state-title">{{ title }}</p>
      <p v-if="description" class="state-desc whitespace-pre-line">{{ description }}</p>
      <slot />
      <div v-if="retryable" class="mt-1">
        <button type="button" class="btn btn-soft btn-sm" @click="$emit('retry')">{{ retryText || '重试' }}</button>
      </div>
    </template>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  type: { type: String, default: 'empty' }, // loading | empty | error | success
  title: { type: String, default: '' },
  description: { type: String, default: '' },
  icon: { type: String, default: '' },
  retryable: { type: Boolean, default: false },
  retryText: { type: String, default: '重试' },
})
defineEmits(['retry'])

const iconOf = (type) => ({ empty: '·', error: '!', success: '✓' }[type] || '·')
const role = computed(() => (props.type === 'error' ? 'alert' : props.type === 'loading' ? 'status' : undefined))
const ariaLive = computed(() => (props.type === 'error' ? 'assertive' : props.type === 'loading' ? 'polite' : undefined))
</script>

<template>
  <div class="toast-stack" aria-live="polite" aria-atomic="false">
    <transition-group name="pop">
      <div
        v-for="item in toasts"
        :key="item.id"
        class="toast"
        :class="typeClass[item.type] || typeClass.info"
        :role="item.type === 'error' ? 'alert' : 'status'">
        <span aria-hidden="true" class="mt-0.5 shrink-0 font-black">{{ iconOf(item.type) }}</span>
        <div class="min-w-0 flex-1">
          <p class="whitespace-pre-line break-words">{{ item.message }}</p>
          <p v-if="item.detail" class="mt-1 text-xs opacity-75">{{ item.detail }}</p>
        </div>
        <button type="button" class="toast-close" :aria-label="closeLabel" @click="dismiss(item.id)">
          <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
        </button>
      </div>
    </transition-group>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { toasts, useToast } from '../composables/useToast.js'

const { t } = useI18n()
const { dismiss } = useToast()
const closeLabel = computed(() => (t('common.close') === 'common.close' ? '关闭' : t('common.close')))

// 静态映射，避免 Tailwind purge 掉动态拼接的类名
const typeClass = {
  success: 'toast-success',
  warning: 'toast-warning',
  error: 'toast-error',
  info: 'toast-info'
}

const iconOf = (type) => ({ success: '✓', warning: '!', error: '×', info: 'i' }[type] || 'i')
</script>

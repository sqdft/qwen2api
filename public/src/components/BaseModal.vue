<template>
  <Teleport to="body">
    <transition name="fade">
      <div
        v-if="open"
        class="modal-mask"
        data-a11y-owned="1"
        @click.self="requestClose">
        <div
          ref="panel"
          class="modal-card"
          :class="maxWidthClass"
          role="dialog"
          aria-modal="true"
          :aria-labelledby="titleId"
          tabindex="-1">
          <h2 :id="titleId" class="modal-title">{{ title }}</h2>
          <p v-if="description" class="modal-desc whitespace-pre-line">{{ description }}</p>

          <div class="mt-4"><slot /></div>

          <div v-if="!hideFooter" class="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" class="btn btn-soft btn-sm" @click="requestClose">{{ cancelText || '取消' }}</button>
            <button
              v-if="confirmText"
              type="button"
              class="btn btn-sm"
              :class="danger ? 'btn-danger' : 'btn-primary'"
              :disabled="busy"
              @click="$emit('confirm')">
              <span v-if="busy" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>
              {{ confirmText }}
            </button>
          </div>
        </div>
      </div>
    </transition>
  </Teleport>
</template>

<script setup>
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: '' },
  description: { type: String, default: '' },
  confirmText: { type: String, default: '' },
  cancelText: { type: String, default: '取消' },
  danger: { type: Boolean, default: false },
  busy: { type: Boolean, default: false },
  hideFooter: { type: Boolean, default: false },
  closable: { type: Boolean, default: true },
  maxWidthClass: { type: String, default: 'max-w-lg' },
})
const emit = defineEmits(['close', 'confirm', 'update:open'])

const titleId = `base-modal-${Math.random().toString(36).slice(2, 9)}`
const panel = ref(null)
let lastFocused = null

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'

const requestClose = () => {
  if (!props.closable) return
  emit('close')
  emit('update:open', false)
}

const onKeydown = (event) => {
  if (!props.open || !panel.value) return
  if (event.key === 'Escape') { event.preventDefault(); requestClose(); return }
  if (event.key !== 'Tab') return
  const nodes = [...panel.value.querySelectorAll(FOCUSABLE)].filter(el => el.offsetParent !== null)
  if (!nodes.length) { event.preventDefault(); panel.value.focus(); return }
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.value)) {
    event.preventDefault(); last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault(); first.focus()
  }
}

watch(() => props.open, async (isOpen) => {
  if (isOpen) {
    lastFocused = document.activeElement
    document.addEventListener('keydown', onKeydown, true)
    await nextTick()
    const first = panel.value?.querySelector(FOCUSABLE)
    ;(first || panel.value)?.focus?.({ preventScroll: true })
  } else {
    document.removeEventListener('keydown', onKeydown, true)
    if (lastFocused?.isConnected) lastFocused.focus?.({ preventScroll: true })
    lastFocused = null
  }
})

onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown, true))
</script>

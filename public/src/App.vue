<template>
  <transition name="fade">
    <div v-if="routeLoading" class="route-progress" aria-hidden="true"></div>
  </transition>

  <router-view v-slot="{ Component }">
    <transition name="fade" mode="out-in">
      <component :is="Component" />
    </transition>
  </router-view>

  <AppToast />
  <AppConfirm />
</template>

<script setup>
import AppToast from './components/AppToast.vue'
import AppConfirm from './components/AppConfirm.vue'
import { routeLoading } from './composables/useToast.js'
import { useModalA11y } from './composables/useModalA11y.js'

// 为既有 .modal-mask 弹窗统一补齐 role / Esc / 焦点陷阱 / 焦点回位
useModalA11y()
</script>

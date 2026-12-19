<template>
  <BaseModal
    :open="Boolean(confirmState)"
    :title="confirmState?.title || ''"
    :description="confirmState?.description || ''"
    :confirm-text="confirmState?.confirmText || t('common.confirm')"
    :cancel-text="confirmState?.cancelText || t('common.cancel')"
    :danger="Boolean(confirmState?.danger)"
    @close="answer(false)"
    @confirm="answer(true)" />
</template>

<script setup>
import { useI18n } from 'vue-i18n'
import BaseModal from './BaseModal.vue'
import { confirmState, useConfirm } from '../composables/useToast.js'

const { t } = useI18n()
const { answer } = useConfirm()
</script>

<template>
  <AppShell :title="t('diagnostics.title')" :subtitle="t('diagnostics.subtitle')">
    <template #actions>
      <button type="button" class="btn btn-primary btn-sm" :disabled="loading" @click="loadDiagnostics">
        {{ loading ? t('diagnostics.loading') : t('diagnostics.rerun') }}
      </button>
    </template>

    <StateBlock v-if="loading && !checks.length" type="loading" class="min-h-[320px]" :title="t('diagnostics.loading')" />
    <StateBlock v-else-if="loadError" type="error" class="min-h-[320px]" :title="loadError" retryable :retry-text="t('common.retry')" @retry="loadDiagnostics" />

    <div v-else class="space-y-5">
      <section class="grid grid-cols-3 gap-3">
        <article class="panel px-4 py-3">
          <div class="flex items-center gap-2 text-xs font-semibold text-slate-500">
            <span class="h-2 w-2 rounded-full bg-emerald-500"></span>{{ t('diagnostics.ok') }}
          </div>
          <div class="mt-1.5 text-2xl font-bold text-emerald-700">{{ summary.ok || 0 }}</div>
        </article>
        <article class="panel px-4 py-3">
          <div class="flex items-center gap-2 text-xs font-semibold text-slate-500">
            <span class="h-2 w-2 rounded-full bg-amber-500"></span>{{ t('diagnostics.warn') }}
          </div>
          <div class="mt-1.5 text-2xl font-bold text-amber-700">{{ summary.warn || 0 }}</div>
        </article>
        <article class="panel px-4 py-3">
          <div class="flex items-center gap-2 text-xs font-semibold text-slate-500">
            <span class="h-2 w-2 rounded-full bg-rose-500"></span>{{ t('diagnostics.error') }}
          </div>
          <div class="mt-1.5 text-2xl font-bold text-rose-700">{{ summary.error || 0 }}</div>
        </article>
      </section>

      <section class="panel overflow-hidden">
        <div class="border-b border-slate-200/70 px-4 py-3">
          <h2 class="panel-title">{{ t('diagnostics.checks') }}</h2>
          <p class="panel-sub">{{ t('diagnostics.generatedAt', { time: generatedAt }) }}</p>
        </div>
        <div class="divide-y divide-slate-100">
          <div v-for="item in checks" :key="item.id" class="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:justify-between">
            <div class="flex min-w-0 items-start gap-3">
              <span class="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" :class="dotClass(item.status)"></span>
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-sm font-bold text-slate-800">{{ item.label }}</span>
                  <span class="badge" :class="badgeClass(item.status)">{{ t(`diagnostics.status${item.status[0].toUpperCase()}${item.status.slice(1)}`) }}</span>
                </div>
                <p class="mt-0.5 break-words text-xs leading-5 text-slate-500">{{ item.detail }}</p>
              </div>
            </div>
            <button v-if="item.action" type="button" class="btn btn-soft btn-sm shrink-0" :disabled="actionBusy === item.id" @click="runAction(item)">
              {{ actionBusy === item.id ? t('diagnostics.running') : item.action.label }}
            </button>
          </div>
        </div>
      </section>
    </div>
  </AppShell>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import axios from 'axios'
import AppShell from '../components/AppShell.vue'
import StateBlock from '../components/StateBlock.vue'
import { useToast } from '../composables/useToast.js'

const { t } = useI18n()
const router = useRouter()
const { success: toastSuccess, warning: toastWarning, error: toastError } = useToast()

const loading = ref(false)
const loadError = ref('')
const checks = ref([])
const summary = ref({ ok: 0, warn: 0, error: 0 })
const generatedAt = ref('')
const actionBusy = ref('')

const adminHeaders = () => ({ Authorization: localStorage.getItem('apiKey') || '' })
const dotClass = status => status === 'ok' ? 'bg-emerald-500' : status === 'error' ? 'bg-rose-500' : 'bg-amber-500'
const badgeClass = status => status === 'ok' ? 'badge-ok' : status === 'error' ? 'badge-bad' : 'badge-warn'

const loadDiagnostics = async () => {
  loading.value = true
  loadError.value = ''
  try {
    const res = await axios.get('/api/diagnostics', { headers: adminHeaders() })
    checks.value = res.data?.checks || []
    summary.value = res.data?.summary || { ok: 0, warn: 0, error: 0 }
    generatedAt.value = res.data?.generatedAt ? new Date(res.data.generatedAt).toLocaleString() : ''
  } catch (error) {
    loadError.value = t('diagnostics.loadFailed') + (error.response?.data?.error || error.message)
  } finally {
    loading.value = false
  }
}

const runAction = async (item) => {
  const action = item.action
  if (!action) return
  if (action.type === 'link') {
    router.push(action.to)
    return
  }
  if (action.type !== 'api') return
  actionBusy.value = item.id
  try {
    const method = (action.method || 'post').toLowerCase()
    await axios[method](action.url, {}, { headers: adminHeaders() })
    toastSuccess(t('diagnostics.actionOk'))
    await loadDiagnostics()
  } catch (error) {
    toastWarning(t('diagnostics.actionFailed') + (error.response?.data?.error || error.message))
  } finally {
    actionBusy.value = ''
  }
}

onMounted(loadDiagnostics)
</script>

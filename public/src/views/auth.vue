<template>
  <div class="flex min-h-screen w-full items-center justify-center px-4 py-10">
    <div class="w-full max-w-[420px]">
      <div class="mb-6 flex flex-col items-center text-center">
        <div class="ocean-accent mb-4 flex h-14 w-14 items-center justify-center rounded-2xl text-2xl font-black text-white shadow-lg shadow-sky-200/70">{{ brandState.logoText }}</div>
        <h1 class="text-2xl font-bold text-slate-900">{{ t('auth.title') }}</h1>
        <p class="mt-1.5 text-sm text-slate-500">{{ t('auth.subtitle') }}</p>
      </div>

      <div class="panel panel-pad">
        <p v-if="reasonMessage" class="alert alert-warn mb-4" role="status">{{ reasonMessage }}</p>

        <label class="field-label" for="auth-key">{{ t('auth.label') }}</label>
        <div class="relative">
          <input
            id="auth-key"
            ref="keyInput"
            v-model.trim="apiKey"
            :type="visible ? 'text' : 'password'"
            autocomplete="current-password"
            class="field pr-12"
            :placeholder="t('auth.placeholder')"
            aria-describedby="auth-hint auth-error"
            @keyup.enter="handleLogin" />
          <button
            type="button"
            class="btn-icon absolute right-1 top-1/2 -translate-y-1/2"
            :aria-label="visible ? t('auth.hideKey') : t('auth.showKey')"
            @click="visible = !visible">
            <svg v-if="visible" class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3 3l18 18M10.6 10.7a2 2 0 002.8 2.8" /><path d="M9.9 5.2A9.6 9.6 0 0112 5c5 0 9 4.5 9 7a11 11 0 01-2.2 3.1M6.2 6.3A11.4 11.4 0 003 12c0 2.5 4 7 9 7a9.4 9.4 0 003.6-.7" /></svg>
            <svg v-else class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" /><circle cx="12" cy="12" r="3" /></svg>
          </button>
        </div>
        <p id="auth-hint" class="field-hint">{{ t('auth.hint') }}</p>

        <p v-if="errorMessage" id="auth-error" class="alert alert-bad mt-3" role="alert">{{ errorMessage }}</p>

        <button type="button" class="btn btn-primary btn-lg mt-4 w-full" :disabled="loading || !apiKey" @click="handleLogin">
          <span v-if="loading" class="h-4 w-4 animate-spin rounded-full border-2 border-white/50 border-t-white" aria-hidden="true"></span>
          {{ loading ? t('auth.logging') : t('auth.login') }}
        </button>
      </div>

      <p class="mt-5 text-center text-xs text-slate-400">{{ brandState.name }} · {{ t('auth.footer') }}</p>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import axios from 'axios'
import { useRoute, useRouter } from 'vue-router'
import { brandState } from '../utils/theme.js'
import { clearVerifyCache } from '../routes/index.js'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const apiKey = ref('')
const loading = ref(false)
const errorMessage = ref('')
const visible = ref(false)
const keyInput = ref(null)

const reasonMessage = computed(() => {
  const key = {
    missing: 'auth.reasonMissing',
    expired: 'auth.reasonExpired',
    forbidden: 'auth.reasonForbidden',
  }[route.query.reason]
  return key ? t(key) : ''
})

const handleLogin = async () => {
  if (loading.value || !apiKey.value) return
  loading.value = true
  errorMessage.value = ''
  try {
    const res = await axios.post('/verify', { apiKey: apiKey.value }, {
      headers: { 'Content-Type': 'application/json' }
    })
    if (res.data.status === 200) {
      localStorage.setItem('apiKey', apiKey.value)
      localStorage.setItem('isAdmin', String(!!res.data.isAdmin))
      clearVerifyCache()
      const redirect = typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/')
        ? route.query.redirect
        : null
      router.push({ path: redirect || (res.data.isAdmin ? '/' : '/chat'), replace: true })
    } else {
      errorMessage.value = t('auth.error')
    }
  } catch (err) {
    errorMessage.value = t('auth.error')
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  nextTick(() => keyInput.value?.focus())
})
</script>

<template>
  <AppShell :title="t('settings.title')" :subtitle="t('settings.subtitle')">
    <div class="space-y-5">
      <!-- API Key 与 Agent 接入 -->
      <section class="panel panel-pad space-y-4">
        <div class="panel-hd">
          <div class="min-w-0">
            <h2 class="panel-title">{{ t('settings.apiKeyTitle') }}</h2>
            <p class="panel-sub">{{ t('settings.apiKeyHint') }}</p>
          </div>
          <span class="badge badge-info shrink-0">{{ t('settings.openaiCompatible') }}</span>
        </div>

        <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div class="subcard">
            <div class="subcard-hd">
              <h3 class="subcard-title">{{ t('settings.adminKey') }}</h3>
              <span class="badge badge-warn">{{ t('settings.adminReadonly') }}</span>
            </div>
            <div class="flex gap-2">
              <input :value="settings.adminKey" type="text" readonly class="field field-sm min-w-0 flex-1 cursor-not-allowed text-slate-500">
              <button type="button" class="btn btn-soft btn-sm shrink-0" :title="t('settings.copyKey')" @click="copyText(settings.adminKey)">{{ t('settings.copy') }}</button>
            </div>
            <p class="field-hint">{{ t('settings.adminKeyHint') }}</p>
          </div>

          <div class="subcard">
            <div class="subcard-hd">
              <h3 class="subcard-title">{{ t('settings.agentAccessTitle') }}</h3>
            </div>
            <div class="space-y-2">
              <div class="flex items-center gap-2">
                <span class="w-24 shrink-0 text-xs font-semibold text-slate-500">{{ t('settings.baseUrl') }}</span>
                <code class="min-w-0 flex-1 truncate rounded-lg border border-slate-200 bg-white/70 px-2.5 py-2 text-xs text-slate-700">{{ apiBaseUrl }}</code>
                <button type="button" class="btn btn-soft btn-sm shrink-0" @click="copyText(apiBaseUrl)">{{ t('settings.copy') }}</button>
              </div>
              <div class="flex items-center gap-2">
                <span class="w-24 shrink-0 text-xs font-semibold text-slate-500">{{ t('settings.defaultModel') }}</span>
                <select v-model="agentModel" class="field field-sm min-w-0 flex-1">
                  <option v-for="model in models" :key="model.id" :value="model.id">{{ model.id }}</option>
                </select>
              </div>
            </div>
          </div>
        </div>

        <div class="subcard">
          <div class="subcard-hd">
            <div class="min-w-0">
              <h3 class="subcard-title">{{ t('settings.regularKeys') }}</h3>
              <p class="field-hint">{{ t('settings.regularKeysHint') }}</p>
            </div>
            <div class="flex flex-wrap gap-2">
              <button type="button" class="btn btn-primary btn-sm" :disabled="keyBusy" @click="generateRegularKey">{{ keyBusy ? t('settings.generating') : t('settings.generateKey') }}</button>
              <button type="button" class="btn btn-soft btn-sm" @click="showAddKeyModal = true">{{ t('settings.addKey') }}</button>
            </div>
          </div>

          <div v-if="settings.regularKeys.length === 0" class="rounded-xl border border-dashed border-slate-300 py-6 text-center text-sm text-slate-400">
            {{ t('settings.noKeysHint') }}
          </div>
          <div v-else class="space-y-2">
            <div v-for="(key, index) in settings.regularKeys" :key="key"
              class="flex flex-col gap-2 rounded-xl border border-slate-200 bg-white/70 p-3 sm:flex-row sm:items-center">
              <span class="badge badge-muted shrink-0">{{ t('settings.keyNumber', { n: index + 1 }) }}</span>
              <code class="min-w-0 flex-1 truncate text-sm text-slate-700">{{ isKeyVisible(index) ? key : maskKey(key) }}</code>
              <div class="flex shrink-0 gap-2">
                <button type="button" class="btn btn-ghost btn-sm" @click="toggleKey(index)">{{ isKeyVisible(index) ? t('settings.hide') : t('settings.show') }}</button>
                <button type="button" class="btn btn-soft btn-sm" @click="copyText(key)">{{ t('settings.copy') }}</button>
                <button type="button" class="btn btn-danger btn-sm" @click="deleteRegularKey(index)">{{ t('settings.delete') }}</button>
              </div>
            </div>
          </div>
        </div>

        <div class="subcard">
          <div class="subcard-hd">
            <div class="min-w-0">
              <h3 class="subcard-title">{{ t('settings.agentConfigTitle') }}</h3>
              <p class="field-hint">{{ t('settings.agentConfigHint') }}</p>
            </div>
            <div class="flex shrink-0 gap-1 rounded-xl border border-slate-200 bg-white/70 p-1">
              <button v-for="tab in agentTabs" :key="tab.value" type="button"
                class="rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors"
                :class="agentTab === tab.value ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-500 hover:text-indigo-600'"
                @click="agentTab = tab.value">{{ tab.label }}</button>
            </div>
          </div>
          <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
            <select v-model="selectedAgentKey" class="field field-sm min-w-0 flex-1">
              <option value="">{{ t('settings.selectKey') }}</option>
              <option v-for="(key, index) in settings.regularKeys" :key="key" :value="key">{{ t('settings.keyNumber', { n: index + 1 }) }} &mdash; {{ maskKey(key) }}</option>
            </select>
            <button type="button" class="btn btn-soft btn-sm shrink-0" :disabled="!selectedAgentKey" @click="copyText(integrationSnippet)">{{ t('settings.copyConfig') }}</button>
          </div>
          <pre class="snippet"><code>{{ integrationSnippet }}</code></pre>
        </div>

        <transition name="fade">
          <div v-if="keyNotice" class="alert" :class="keyNotice.type === 'success' ? 'alert-ok' : 'alert-bad'">{{ keyNotice.text }}</div>
        </transition>
      </section>

      <!-- 运行参数 -->
      <section>
        <div class="mb-3 flex flex-wrap items-baseline gap-2">
          <h2 class="section-title">{{ t('settings.runtimeTitle') }}</h2>
          <span class="text-xs text-slate-400">{{ t('settings.runtimeHint') }}</span>
          <span class="badge" :class="persistenceAvailable ? 'badge-ok' : 'badge-warn'">
            {{ persistenceAvailable ? t('settings.persistenceOn') : t('settings.persistenceOff') }}
          </span>
        </div>
        <div v-if="!persistenceAvailable" class="alert alert-bad mb-4">
          {{ t('settings.persistenceOffHint') }}
        </div>
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          <!-- 自动刷新 -->
          <div class="panel panel-pad flex flex-col gap-3">
            <h3 class="card-title">{{ t('settings.autoRefresh') }}</h3>
            <label class="check-row">
              <input v-model="settings.autoRefresh" type="checkbox" class="check">
              <span>{{ t('settings.enableAutoRefresh') }}</span>
            </label>
            <div>
              <label class="field-label">{{ t('settings.refreshInterval') }}</label>
              <input v-model.number="settings.autoRefreshInterval" type="number" class="field">
            </div>
            <div class="mt-auto flex justify-end border-t border-slate-200/70 pt-3">
              <button type="button" class="btn btn-primary btn-sm" :disabled="savingKey === 'saveAutoRefresh'" @click="saveAutoRefresh"><span v-if="savingKey === 'saveAutoRefresh'" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>{{ savingKey === 'saveAutoRefresh' ? t('settings.saving') : t('settings.save') }}</button>
            </div>
          </div>

          <!-- 批量登录并发数 -->
          <div class="panel panel-pad flex flex-col gap-3">
            <h3 class="card-title">{{ t('settings.batchConcurrency') }}</h3>
            <div>
              <label class="field-label">{{ t('settings.batchConcurrencyDesc') }}</label>
              <input v-model.number="settings.batchLoginConcurrency" type="number" min="1" max="20" class="field">
              <p class="field-hint">{{ t('settings.batchConcurrencyHint') }}</p>
            </div>
            <div class="mt-auto flex justify-end border-t border-slate-200/70 pt-3">
              <button type="button" class="btn btn-primary btn-sm" :disabled="savingKey === 'saveBatchLoginConcurrency'" @click="saveBatchLoginConcurrency"><span v-if="savingKey === 'saveBatchLoginConcurrency'" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>{{ savingKey === 'saveBatchLoginConcurrency' ? t('settings.saving') : t('settings.save') }}</button>
            </div>
          </div>

          <!-- 思考输出 -->
          <div class="panel panel-pad flex flex-col gap-3">
            <h3 class="card-title">{{ t('settings.thinkOutput') }}</h3>
            <label class="check-row">
              <input v-model="settings.outThink" type="checkbox" class="check">
              <span>{{ t('settings.enableThinkOutput') }}</span>
            </label>
            <p class="field-hint flex-1">{{ t('settings.thinkOutputHint') }}</p>
            <div class="mt-auto flex justify-end border-t border-slate-200/70 pt-3">
              <button type="button" class="btn btn-primary btn-sm" :disabled="savingKey === 'saveOutThink'" @click="saveOutThink"><span v-if="savingKey === 'saveOutThink'" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>{{ savingKey === 'saveOutThink' ? t('settings.saving') : t('settings.save') }}</button>
            </div>
          </div>

          <!-- MiniMax 深度思考 -->
          <div class="panel panel-pad flex flex-col gap-3">
            <h3 class="card-title">{{ t('settings.minimaxThinking') }}</h3>
            <label class="check-row">
              <input v-model="settings.minimaxThinking" type="radio" value="auto" class="check">
              <span>{{ t('settings.minimaxThinkingAuto') }}</span>
            </label>
            <label class="check-row">
              <input v-model="settings.minimaxThinking" type="radio" value="on" class="check">
              <span>{{ t('settings.minimaxThinkingOn') }}</span>
            </label>
            <label class="check-row">
              <input v-model="settings.minimaxThinking" type="radio" value="off" class="check">
              <span>{{ t('settings.minimaxThinkingOff') }}</span>
            </label>
            <p class="field-hint flex-1">{{ t('settings.minimaxThinkingHint') }}</p>
            <div class="mt-auto flex justify-end border-t border-slate-200/70 pt-3">
              <button type="button" class="btn btn-primary btn-sm" :disabled="savingKey === 'saveMinimaxThinking'" @click="saveMinimaxThinking"><span v-if="savingKey === 'saveMinimaxThinking'" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>{{ savingKey === 'saveMinimaxThinking' ? t('settings.saving') : t('settings.save') }}</button>
            </div>
          </div>

          <!-- 推理输出格式 -->
          <div class="panel panel-pad flex flex-col gap-3">
            <h3 class="card-title">{{ t('settings.reasoningFormat') }}</h3>
            <label class="check-row">
              <input v-model="settings.legacyReasoningInContent" type="checkbox" class="check">
              <span>{{ t('settings.enableLegacyReasoning') }}</span>
            </label>
            <p class="field-hint flex-1">{{ t('settings.legacyReasoningHint') }}</p>
            <div class="mt-auto flex justify-end border-t border-slate-200/70 pt-3">
              <button type="button" class="btn btn-primary btn-sm" :disabled="savingKey === 'saveLegacyReasoning'" @click="saveLegacyReasoning"><span v-if="savingKey === 'saveLegacyReasoning'" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>{{ savingKey === 'saveLegacyReasoning' ? t('settings.saving') : t('settings.save') }}</button>
            </div>
          </div>

          <!-- 搜索信息模式 -->
          <div class="panel panel-pad flex flex-col gap-3">
            <h3 class="card-title">{{ t('settings.searchMode') }}</h3>
            <div class="flex-1">
              <select v-model="settings.searchInfoMode" class="field">
                <option value="table">{{ t('settings.searchTable') }}</option>
                <option value="text">{{ t('settings.searchText') }}</option>
              </select>
              <p class="field-hint">{{ t('settings.searchModeHint') }}</p>
            </div>
            <div class="mt-auto flex justify-end border-t border-slate-200/70 pt-3">
              <button type="button" class="btn btn-primary btn-sm" :disabled="savingKey === 'saveSearchInfoMode'" @click="saveSearchInfoMode"><span v-if="savingKey === 'saveSearchInfoMode'" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>{{ savingKey === 'saveSearchInfoMode' ? t('settings.saving') : t('settings.save') }}</button>
            </div>
          </div>

          <!-- 网络重试 -->
          <div class="panel panel-pad flex flex-col gap-3">
            <h3 class="card-title">{{ t('settings.retryTitle') }}</h3>
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="field-label">{{ t('settings.retryCountLabel') }}</label>
                <input v-model.number="settings.chatRetryCount" type="number" min="0" max="10" class="field">
              </div>
              <div>
                <label class="field-label">{{ t('settings.retryBackoffLabel') }}</label>
                <input v-model.number="settings.chatRetryBackoffMs" type="number" min="0" max="60000" class="field">
              </div>
            </div>
            <p class="field-hint flex-1">{{ t('settings.retryHint') }}</p>
            <div class="mt-auto flex justify-end border-t border-slate-200/70 pt-3">
              <button type="button" class="btn btn-primary btn-sm" :disabled="savingKey === 'saveRetryConfig'" @click="saveRetryConfig"><span v-if="savingKey === 'saveRetryConfig'" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>{{ savingKey === 'saveRetryConfig' ? t('settings.saving') : t('settings.save') }}</button>
            </div>
          </div>
        </div>

        <!-- 模型别名 / 自动降级 -->
        <div class="panel panel-pad mt-4 flex flex-col gap-3">
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h3 class="card-title">{{ t('settings.modelAliasesTitle') }}</h3>
              <p class="field-hint">{{ t('settings.modelAliasesHint') }}</p>
            </div>
            <span class="badge badge-info">{{ t('settings.modelAliasesBadge') }}</span>
          </div>
          <textarea v-model="modelAliasesText" rows="6" class="field font-mono text-xs leading-6" :placeholder="modelAliasesPlaceholder"></textarea>
          <div class="flex justify-end border-t border-slate-200/70 pt-3">
            <button type="button" class="btn btn-primary btn-sm" :disabled="savingKey === 'saveModelAliases'" @click="saveModelAliases">
              <span v-if="savingKey === 'saveModelAliases'" class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>
              {{ savingKey === 'saveModelAliases' ? t('settings.saving') : t('settings.save') }}
            </button>
          </div>
        </div>
      </section>

      <!-- 外观与品牌 -->
      <section>
        <div class="mb-3 flex items-baseline gap-2">
          <h2 class="section-title">{{ t('settings.brandTitle') }}</h2>
          <span class="text-xs text-slate-400">{{ t('settings.brandHint') }}</span>
        </div>
        <div class="panel panel-pad grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          <div class="flex flex-col gap-4">
            <div>
              <h3 class="card-title mb-2">{{ t('settings.themeLight') }} / {{ t('settings.themeDark') }}</h3>
              <div class="flex gap-2">
                <button type="button" class="btn btn-sm" :class="theme === 'light' ? 'btn-primary' : 'btn-soft'" @click="switchTheme('light')">{{ t('settings.themeLight') }}</button>
                <button type="button" class="btn btn-sm" :class="theme === 'dark' ? 'btn-primary' : 'btn-soft'" @click="switchTheme('dark')">{{ t('settings.themeDark') }}</button>
              </div>
            </div>
            <div>
              <h3 class="card-title mb-2">{{ t('settings.language') }}</h3>
              <div class="flex gap-2">
                <button type="button" class="btn btn-sm" :class="localeNow === 'zh' ? 'btn-primary' : 'btn-soft'" @click="switchLocale('zh')">中文</button>
                <button type="button" class="btn btn-sm" :class="localeNow === 'en' ? 'btn-primary' : 'btn-soft'" @click="switchLocale('en')">English</button>
              </div>
            </div>
          </div>

          <div class="flex flex-col gap-3">
            <div>
              <label class="field-label" for="brand-name">{{ t('settings.brandName') }}</label>
              <input id="brand-name" v-model="brandForm.name" class="field" maxlength="32" />
            </div>
            <div>
              <label class="field-label" for="brand-sub">{{ t('settings.brandSub') }}</label>
              <input id="brand-sub" v-model="brandForm.sub" class="field" maxlength="32" />
            </div>
            <div>
              <label class="field-label" for="brand-logo">{{ t('settings.brandLogo') }}</label>
              <input id="brand-logo" v-model="brandForm.logoText" class="field" maxlength="2" />
            </div>
          </div>

          <div class="flex flex-col gap-3">
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="field-label" for="brand-primary">{{ t('settings.brandPrimary') }}</label>
                <input id="brand-primary" v-model="brandForm.primary" type="color" class="field h-11 p-1" />
              </div>
              <div>
                <label class="field-label" for="brand-accent">{{ t('settings.brandAccent') }}</label>
                <input id="brand-accent" v-model="brandForm.accent" type="color" class="field h-11 p-1" />
              </div>
            </div>
            <div class="mt-auto flex flex-wrap justify-end gap-2 border-t border-slate-200/70 pt-3">
              <button type="button" class="btn btn-ghost btn-sm" @click="resetBrandSettings">{{ t('settings.brandReset') }}</button>
              <button type="button" class="btn btn-primary btn-sm" @click="saveBrandSettings">{{ t('settings.save') }}</button>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- 添加 API Key -->
    <transition name="fade">
      <div v-if="showAddKeyModal" class="modal-mask" @click.self="showAddKeyModal = false">
        <div class="modal-card">
          <h3 class="panel-title mb-3">{{ t('settings.addKeyTitle') }}</h3>
          <input v-model="newApiKey" type="text" :placeholder="t('settings.addKeyPlaceholder')" class="field mb-4">
          <div class="flex justify-end gap-2">
            <button type="button" class="btn btn-ghost" @click="showAddKeyModal = false">{{ t('settings.cancel') }}</button>
            <button type="button" class="btn btn-primary" @click="addRegularKey">{{ t('settings.add') }}</button>
          </div>
        </div>
      </div>
    </transition>
  </AppShell>
</template>

<script setup>
import { ref, computed, onBeforeUnmount, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import axios from 'axios'
import AppShell from '../components/AppShell.vue'
import { useConfirm, useToast } from '../composables/useToast.js'
import { applyBrand, currentTheme, getLocale, loadBrand, onThemeChange, resetBrand, setLocale } from '../utils/theme.js'

const { t, locale } = useI18n()

// 统一反馈层：Toast / 确认框（不再使用原生 alert / confirm）
const { success: toastSuccess, warning: toastWarning, error: toastError, info: toastInfo } = useToast()
const { ask: askConfirm } = useConfirm()
const showToast = (message, type = 'success') => {
  if (type === 'error') return toastError(message)
  if (type === 'warning') return toastWarning(message)
  if (type === 'info') return toastInfo(message)
  return toastSuccess(message)
}
const savingKey = ref('')

// 外观与品牌（白标）：仅保存在当前浏览器
const theme = ref(currentTheme())
const localeNow = ref(getLocale())
const brandForm = ref({ ...loadBrand() })
const switchTheme = (next) => { theme.value = applyTheme(next) }
const switchLocale = (next) => {
  localeNow.value = setLocale(next)
  locale.value = next
}
const saveBrandSettings = () => {
  applyBrand(brandForm.value)
  showToast(t('settings.brandSaved'))
}
const resetBrandSettings = () => {
  resetBrand()
  brandForm.value = { ...loadBrand() }
  showToast(t('settings.brandSaved'))
}
let stopThemeWatch = null

const settings = ref({
    adminKey: '',
    regularKeys: [],
    defaultHeaders: '',
    defaultCookie: '',
    autoRefresh: false,
    autoRefreshInterval: 21600,
    batchLoginConcurrency: 5,
    outThink: false,
    minimaxThinking: 'auto',
    legacyReasoningInContent: false,
    searchInfoMode: 'table',
    chatRetryCount: 1,
    chatRetryBackoffMs: 400,
    dataSaveMode: 'none',
    persistenceAvailable: false
})
const modelAliasesText = ref('{}')
const modelAliasesPlaceholder = `{\n  "gpt-4o": ["glm-5.2", "kimi-k2.5", "Qwen3.6-Plus"]\n}`

// 保存反馈：后端返回 persisted=false 时提示「仅本次运行生效」，不再静默假成功
const notifySaved = (okMessage, response) => {
    const persisted = response?.data?.persisted
    if (persisted === false) {
        showToast(`${okMessage}（${t('settings.notPersisted')}）`, 'warning')
    } else {
        showToast(okMessage)
    }
}

const showAddKeyModal = ref(false)
const newApiKey = ref('')
const keyBusy = ref(false)
const visibleKeyIndexes = ref([])
const selectedAgentKey = ref('')
const agentTab = ref('openai')
const models = ref([])
const agentModel = ref('')
const keyNotice = ref(null)
const apiBaseUrl = `${window.location.origin}/v1`

const agentTabs = computed(() => [
    { value: 'openai', label: t('settings.openaiTab') },
    { value: 'codex', label: t('settings.codexTab') },
    { value: 'hermes', label: t('settings.hermesTab') }
])

const integrationSnippet = computed(() => {
    const apiKey = selectedAgentKey.value || t('settings.generateKeyFirst')
    const model = agentModel.value || 'qwen3-coder-plus'

    if (agentTab.value === 'hermes') {
        return JSON.stringify({
            provider: 'openai',
            base_url: apiBaseUrl,
            api_key: apiKey,
            model
        }, null, 2)
    }

    if (agentTab.value === 'codex') {
        return `# 在 PowerShell 中设置环境变量：
# $env:QWEN2API_API_KEY="${apiKey}"

# 写入 ~/.codex/config.toml：
model = "${model}"
model_provider = "qwen2api"

[model_providers.qwen2api]
name = "Qwen2API"
base_url = "${apiBaseUrl}"
env_key = "QWEN2API_API_KEY"
wire_api = "responses"`
    }

    return `OPENAI_BASE_URL=${apiBaseUrl}
OPENAI_API_KEY=${apiKey}
OPENAI_MODEL=${model}`
})

const adminHeaders = () => ({
    'Authorization': localStorage.getItem('apiKey') || ''
})

let noticeTimer = null
const showKeyNotice = (text, type = 'success') => {
    keyNotice.value = { text, type }
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => { keyNotice.value = null }, 4500)
}

const maskKey = (key) => {
    if (!key) return ''
    if (key.length <= 12) return `${key.slice(0, 4)}${'\u2022'.repeat(4)}${key.slice(-3)}`
    return `${key.slice(0, 9)}${'\u2022'.repeat(8)}${key.slice(-5)}`
}

const isKeyVisible = (index) => visibleKeyIndexes.value.includes(index)
const toggleKey = (index) => {
    visibleKeyIndexes.value = isKeyVisible(index)
        ? visibleKeyIndexes.value.filter(item => item !== index)
        : [...visibleKeyIndexes.value, index]
}

const copyText = async (text) => {
    if (!text) return
    try {
        await navigator.clipboard.writeText(text)
        showKeyNotice(t('settings.copied'))
    } catch (error) {
        const input = document.createElement('textarea')
        input.value = text
        document.body.appendChild(input)
        input.select()
        document.execCommand('copy')
        input.remove()
        showKeyNotice(t('settings.copied'))
    }
}

const loadModels = async () => {
    try {
        const res = await axios.get('/v1/models', { headers: adminHeaders() })
        models.value = res.data?.data || []
        if (!models.value.some(item => item.id === agentModel.value)) {
            agentModel.value = models.value[0]?.id || ''
        }
    } catch (error) {
        models.value = []
    }
}

const loadSettings = async () => {
    try {
        const res = await axios.get('/api/settings', {
            headers: {
                'Authorization': localStorage.getItem('apiKey')
            }
        })
        settings.value.adminKey = res.data.adminKey || ''
        settings.value.regularKeys = res.data.regularKeys || []
        if (!settings.value.regularKeys.includes(selectedAgentKey.value)) {
            selectedAgentKey.value = settings.value.regularKeys[0] || ''
        }
        visibleKeyIndexes.value = []
        settings.value.defaultHeaders = JSON.stringify(res.data.defaultHeaders)
        settings.value.defaultCookie = res.data.defaultCookie
        settings.value.autoRefresh = res.data.autoRefresh
        settings.value.autoRefreshInterval = res.data.autoRefreshInterval
        settings.value.batchLoginConcurrency = res.data.batchLoginConcurrency
        settings.value.outThink = res.data.outThink
        if (res.data.minimaxThinking !== undefined) settings.value.minimaxThinking = res.data.minimaxThinking
        settings.value.legacyReasoningInContent = res.data.legacyReasoningInContent
        settings.value.searchInfoMode = res.data.searchInfoMode
        if (res.data.chatRetryCount !== undefined) settings.value.chatRetryCount = res.data.chatRetryCount
        if (res.data.chatRetryBackoffMs !== undefined) settings.value.chatRetryBackoffMs = res.data.chatRetryBackoffMs
        settings.value.dataSaveMode = res.data.dataSaveMode || 'none'
        settings.value.persistenceAvailable = Boolean(res.data.persistenceAvailable)
        modelAliasesText.value = JSON.stringify(res.data.modelAliases || {}, null, 2)
    } catch (error) {
        console.error('loadSettings error:', error)
    }
}

const saveAutoRefresh = async () => {
    savingKey.value = 'saveAutoRefresh'
    try {
        const res = await axios.post('/api/setAutoRefresh', {
            autoRefresh: settings.value.autoRefresh,
            autoRefreshInterval: settings.value.autoRefreshInterval
        }, {
            headers: adminHeaders()
        })
        notifySaved(t('smsg.autoRefreshSaved'), res)
    } catch (error) {
        showToast(t('smsg.autoRefreshFailed') + error.message, 'error')
    } finally {
        savingKey.value = ''
    }
}
const saveBatchLoginConcurrency = async () => {
    savingKey.value = 'saveBatchLoginConcurrency'
    try {
        const res = await axios.post('/api/setBatchLoginConcurrency', {
            batchLoginConcurrency: settings.value.batchLoginConcurrency
        }, {
            headers: adminHeaders()
        })
        notifySaved(t('smsg.batchSaved'), res)
    } catch (error) {
        showToast(t('smsg.batchFailed') + error.message, 'error')
    } finally {
        savingKey.value = ''
    }
}
const saveOutThink = async () => {
    savingKey.value = 'saveOutThink'
    try {
        const res = await axios.post('/api/setOutThink', { outThink: settings.value.outThink }, {
            headers: adminHeaders()
        })
        notifySaved(t('smsg.thinkSaved'), res)
    } catch (error) {
        showToast(t('smsg.thinkFailed') + error.message, 'error')
    } finally {
        savingKey.value = ''
    }
}
const saveMinimaxThinking = async () => {
    savingKey.value = 'saveMinimaxThinking'
    try {
        const res = await axios.post('/api/setMinimaxThinking', { minimaxThinking: settings.value.minimaxThinking }, {
            headers: adminHeaders()
        })
        notifySaved(t('smsg.minimaxThinkingSaved'), res)
    } catch (error) {
        showToast(t('smsg.minimaxThinkingFailed') + error.message, 'error')
    } finally {
        savingKey.value = ''
    }
}
const saveLegacyReasoning = async () => {
    savingKey.value = 'saveLegacyReasoning'
    try {
        const res = await axios.post('/api/setLegacyReasoning', { legacyReasoningInContent: settings.value.legacyReasoningInContent }, {
            headers: adminHeaders()
        })
        notifySaved(t('smsg.legacyReasoningSaved'), res)
    } catch (error) {
        showToast(t('smsg.legacyReasoningFailed') + error.message, 'error')
    } finally {
        savingKey.value = ''
    }
}
const saveSearchInfoMode = async () => {
    savingKey.value = 'saveSearchInfoMode'
    try {
        const res = await axios.post('/api/search-info-mode', { searchInfoMode: settings.value.searchInfoMode }, {
            headers: adminHeaders()
        })
        notifySaved(t('smsg.searchModeSaved'), res)
    } catch (error) {
        showToast(t('smsg.searchModeFailed') + error.message, 'error')
    } finally {
        savingKey.value = ''
    }
}
const saveModelAliases = async () => {
    savingKey.value = 'saveModelAliases'
    try {
        let parsed
        try {
            parsed = JSON.parse(modelAliasesText.value || '{}')
        } catch (error) {
            showToast(t('smsg.modelAliasesInvalid'), 'error')
            return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            showToast(t('smsg.modelAliasesInvalid'), 'error')
            return
        }
        const res = await axios.post('/api/setModelAliases', { modelAliases: parsed }, { headers: adminHeaders() })
        modelAliasesText.value = JSON.stringify(res.data?.modelAliases || {}, null, 2)
        notifySaved(t('smsg.modelAliasesSaved'), res)
    } catch (error) {
        showToast(t('smsg.modelAliasesFailed') + (error.response?.data?.error || error.message), 'error')
    } finally {
        savingKey.value = ''
    }
}

const saveRetryConfig = async () => {
    savingKey.value = 'saveRetryConfig'
    try {
        const res = await axios.post('/api/setRetryConfig', {
            chatRetryCount: settings.value.chatRetryCount,
            chatRetryBackoffMs: settings.value.chatRetryBackoffMs
        }, {
            headers: adminHeaders()
        })
        notifySaved(t('smsg.retrySaved'), res)
    } catch (error) {
        showToast(t('smsg.retryFailed') + (error.response?.data?.error || error.message), 'error')
    } finally {
        savingKey.value = ''
    }
}

// API Key 管理相关函数
const generateRegularKey = async () => {
    if (keyBusy.value) return
    keyBusy.value = true
    try {
        const res = await axios.post('/api/generateRegularKey', {}, { headers: adminHeaders() })
        await loadSettings()
        selectedAgentKey.value = res.data.apiKey
        await copyText(res.data.apiKey)
        showKeyNotice(t('settings.keyGeneratedAndCopied'))
    } catch (error) {
        showKeyNotice(t('smsg.keyAddFailed') + (error.response?.data?.error || error.message), 'error', 'error')
    } finally {
        keyBusy.value = false
    }
}

const addRegularKey = async () => {
    if (!newApiKey.value.trim()) {
        showToast(t('smsg.enterKey'))
        return
    }

    try {
        await axios.post('/api/addRegularKey', { apiKey: newApiKey.value.trim() }, {
            headers: adminHeaders()
        })
        showKeyNotice(t('smsg.keyAdded'))
        newApiKey.value = ''
        showAddKeyModal.value = false
        await loadSettings()
    } catch (error) {
        showKeyNotice(t('smsg.keyAddFailed') + (error.response?.data?.error || error.message), 'error', 'error')
    }
}

const deleteRegularKey = async (index) => {
    if (!(await askConfirm({
        title: t('settings.delete'),
        description: t('smsg.confirmDeleteKey'),
        confirmText: t('common.confirm'),
        danger: true
    }))) return

    const keyToDelete = settings.value.regularKeys[index]
    try {
        await axios.post('/api/deleteRegularKey', { apiKey: keyToDelete }, {
            headers: adminHeaders()
        })
        showKeyNotice(t('smsg.keyDeleted'))
        await loadSettings()
    } catch (error) {
        showKeyNotice(t('smsg.keyDeleteFailed') + (error.response?.data?.error || error.message), 'error', 'error')
    }
}

onMounted(async () => {
    await Promise.all([loadSettings(), loadModels()])
    stopThemeWatch = onThemeChange(next => { theme.value = next })
})

onBeforeUnmount(() => {
    stopThemeWatch?.()
})
</script>
<style scoped>
.subcard {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    border-radius: 0.75rem;
    border: 1px solid rgb(226 232 240 / 0.9);
    background: rgb(255 255 255 / 0.55);
    padding: 1rem;
}

.subcard-hd {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
}

.subcard-title {
    font-size: 0.9375rem;
    font-weight: 700;
    color: rgb(15 23 42);
}

.card-title {
    font-size: 0.9375rem;
    font-weight: 700;
    color: rgb(15 23 42);
}

.check-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.875rem;
    color: rgb(51 65 85);
    cursor: pointer;
}

.check {
    height: 1.05rem;
    width: 1.05rem;
    border-radius: 0.35rem;
    border: 1px solid rgb(203 213 225);
    accent-color: rgb(79 70 229);
}

.field-sm {
    height: 2.25rem;
    padding: 0 0.625rem;
    font-size: 0.8125rem;
}

.snippet {
    overflow-x: auto;
    border-radius: 0.75rem;
    border: 1px solid rgb(226 232 240);
    background: rgb(248 250 252);
    padding: 0.875rem 1rem;
    font-size: 0.75rem;
    line-height: 1.6;
    color: rgb(51 65 85);
}

/* .modal-mask / .modal-card 已统一到 src/style.css 的全局实现
   （CSS 变量 + 暗色 + 统一焦点协议），此处不再重复定义。 */
/* ===== 暗色适配 ===== */
[data-theme="dark"] .subcard {
  background-color: var(--surface-soft);
  border-color: var(--border);
}
[data-theme="dark"] .snippet {
  background-color: var(--surface-sunken);
  border-color: var(--border);
  color: var(--text);
}
[data-theme="dark"] .card-title { color: var(--text-strong); }
</style>

<template>
  <AppShell :title="t('chat.title')" :subtitle="t('chat.subtitle')" :flush="true">
    <template #actions>
      <button type="button" class="btn btn-primary btn-sm" :disabled="state.isSending" @click="clearChat" :title="t('chat.newChat')">
        <svg class="button-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
        <span>{{ t('chat.newChat') }}</span>
      </button>
      <button type="button" class="btn btn-sm" :class="state.historyOpen ? 'btn-primary' : 'btn-soft'" @click="toggleHistory" :title="t('chat.history')">
        <svg class="button-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 4.5h10M5 8.5h10M5 12.5h6M4 16h12a1 1 0 0 0 1-1V3a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1Z" /></svg>
        <span>{{ t('chat.history') }}</span>
        <b v-if="state.history.length" class="history-count">{{ state.history.length }}</b>
      </button>
      <span class="badge" :class="state.loadError ? 'badge-bad' : 'badge-ok'" aria-live="polite">
        <i class="status-dot" :class="state.loadError ? 'dot-bad' : 'dot-ok'"></i>
        {{ state.loadError ? t('chat.serviceError') : t('chat.serviceOnline') }}
      </span>
    </template>

    <div class="chat-page">

      <Teleport to="body">
        <Transition name="history-panel">
          <div v-if="state.historyOpen" class="history-layer" @click.self="closeHistory">
            <aside class="history-drawer" role="dialog" aria-modal="true" :aria-label="t('chat.history')">
              <div class="history-drawer-head">
                <div class="history-heading">
                  <span class="history-heading-icon">
                    <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 4.5h10M5 8.5h10M5 12.5h6M4 16h12a1 1 0 0 0 1-1V3a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1Z" /></svg>
                  </span>
                  <div><strong>{{ t('chat.historyTitle') }}</strong><small>{{ t('chat.historyHint') }}</small></div>
                </div>
                <button class="drawer-close" type="button" @click="closeHistory" :title="t('chat.closeHistory')" :aria-label="t('chat.closeHistory')">
                  <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" /></svg>
                </button>
              </div>

              <div class="history-tools">
                <button type="button" class="new-chat-button" :disabled="state.isSending" @click="clearChat">
                  <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
                  {{ t('chat.newChat') }}
                </button>
                <label v-if="state.history.length" class="history-search">
                  <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="4.5" /><path d="m12 12 4 4" /></svg>
                  <input v-model.trim="state.historySearch" type="search" :placeholder="t('chat.searchHistory')" />
                </label>
              </div>

              <div v-if="filteredHistory.length" class="history-list">
                <article v-for="record in filteredHistory" :key="record.id" class="history-item" :class="{ current: record.id === state.conversationId }">
                  <button type="button" class="history-item-main" :disabled="state.isSending" @click="loadConversation(record)">
                    <span class="history-item-title">
                      <strong>{{ record.title }}</strong>
                      <i v-if="record.id === state.conversationId">{{ t('chat.currentConversation') }}</i>
                    </span>
                    <small>
                      <span>{{ formatHistoryTime(record.updatedAt) }}</span>
                      <span>{{ record.messageCount || record.messages.length }} {{ t('chat.messageCount') }}</span>
                      <span v-if="record.model">{{ record.model }}</span>
                    </small>
                  </button>
                  <button type="button" class="history-delete" :disabled="state.isSending" @click="removeHistory(record.id)" :title="t('chat.deleteHistory')" :aria-label="t('chat.deleteHistory')">
                    <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 6h12M8 3h4l1 3H7l1-3ZM6.5 6l.6 10h5.8l.6-10M8.5 9v4M11.5 9v4" /></svg>
                  </button>
                </article>
              </div>
              <div v-else-if="state.history.length" class="history-empty history-search-empty">
                <span class="history-empty-icon"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5" /><path d="m13 13 4 4" /></svg></span><strong>{{ t('chat.historySearchEmpty') }}</strong><small>{{ t('chat.historySearchEmptyHint') }}</small>
              </div>
              <div v-else class="history-empty">
                <span class="history-empty-icon">Q</span><strong>{{ t('chat.historyEmpty') }}</strong><small>{{ t('chat.historyEmptyHint') }}</small>
              </div>

              <div class="history-drawer-foot">
                <span>{{ t('chat.localOnly') }}</span>
                <button v-if="otherHistoryCount" type="button" class="clear-history-button" :disabled="state.isSending" @click="clearHistory">{{ t('chat.clearHistory') }}（{{ otherHistoryCount }}）</button>
              </div>
            </aside>
          </div>
        </Transition>
      </Teleport>

      <main ref="messagesEl" class="message-stage">
        <section v-if="state.messages.length === 0" class="welcome-panel">
          <header class="welcome-head">
            <div class="welcome-orb">Q</div>
            <div class="welcome-copy">
              <p class="welcome-kicker">{{ t('chat.welcomeKicker') }}</p>
              <h1>{{ t('chat.welcomeTitle') }}</h1>
              <p class="welcome-description">{{ t('chat.welcomeDescription') }}</p>
            </div>
          </header>
          <div v-for="group in suggestionGroups" :key="group.key" class="suggestion-group">
            <div class="suggestion-group-hd">
              <span class="suggestion-group-title">{{ group.label }}</span>
              <span class="suggestion-group-rule"></span>
            </div>
            <div class="suggestion-grid" :class="group.items.length > 3 ? 'cols-4' : 'cols-3'">
              <button v-for="suggestion in group.items" :key="suggestion.title" class="suggestion-card" @click="useSuggestion(suggestion)">
                <span class="suggestion-icon">{{ suggestion.badge }}</span>
                <strong>{{ suggestion.title }}</strong>
                <small>{{ suggestion.description }}</small>
                <span class="suggestion-action">{{ suggestionActionLabel(suggestion) }}</span>
              </button>
            </div>
          </div>
        </section>

        <section v-else class="message-list">
          <article v-for="(message, index) in state.messages" :key="message.id" class="message-row" :class="`role-${message.role}`">
            <div class="message-avatar">{{ message.role === 'user' ? t('chat.youShort') : providerInitial(message.model) }}</div>
            <div class="message-card">
              <div class="message-meta">
                <span>{{ message.role === 'user' ? t('chat.you') : providerLabel(message.model) }}</span>
                <button v-if="message.content" class="copy-message" @click="copyMessage(message.content)">{{ t('chat.copy') }}</button>
              </div>
              <div v-if="message.attachments?.length" class="message-attachments" :class="{ 'has-video': message.attachments.some(item => item.kind === 'video') }">
                <figure v-for="attachment in message.attachments" :key="attachment.id || attachment.name" class="message-attachment">
                  <img v-if="attachment.kind === 'image' && attachment.previewUrl" :src="attachment.previewUrl" :alt="attachment.name" @click="openAttachmentPreview(attachment)" />
                  <video v-else-if="attachment.kind === 'video' && attachment.previewUrl" :src="attachment.previewUrl" controls preload="metadata"></video>
                  <div v-else class="expired-preview">
                    <span>{{ attachment.kind === 'video' ? 'VIDEO' : 'IMG' }}</span><small>{{ t('chat.previewExpired') }}</small>
                  </div>
                  <figcaption><span :title="attachment.name">{{ attachment.name }}</span><small>{{ formatFileSize(attachment.size) }}</small></figcaption>
                </figure>
              </div>
              <div v-if="message.content" class="message-content">
                <template v-for="(part, partIndex) in parseMessageContent(message.content)" :key="`${message.id}-${partIndex}`">
                  <div v-if="part.type === 'text' && message.role === 'assistant'" class="message-text markdown-body" v-html="renderMarkdown(part.text, { copyLabel: t('chat.copy') })"></div>
                  <div v-else-if="part.type === 'text'" class="message-text">{{ part.text }}</div>
                  <figure v-else-if="part.type === 'image'" class="generated-media generated-image">
                    <img :src="part.url" :alt="part.alt" loading="lazy" referrerpolicy="no-referrer" @click="openGeneratedMedia(part.url)" />
                    <figcaption><span>{{ part.alt }}</span><a :href="part.url" target="_blank" rel="noopener noreferrer">{{ t('chat.openOriginal') }}</a></figcaption>
                  </figure>
                  <figure v-else-if="part.type === 'video'" class="generated-media generated-video">
                    <video :src="part.url" controls preload="metadata" referrerpolicy="no-referrer"></video>
                    <figcaption><span>{{ part.alt }}</span><a :href="part.url" target="_blank" rel="noopener noreferrer">{{ t('chat.openVideo') }}</a></figcaption>
                  </figure>
                  <div v-else-if="part.type === 'blocked'" class="blocked-media">{{ part.text }}</div>
                </template>
              </div>
              <div v-else-if="state.isSending && index === state.messages.length - 1" class="typing-indicator" role="status" aria-label="loading"><span></span><span></span><span></span></div>
              <div v-if="message.toolCalls?.length" class="tool-call-box">
                <div class="tool-call-heading"><span>TOOL</span><strong>{{ t('chat.toolCallDetected') }}</strong><i :class="`tool-status-${message.toolStatus || 'requested'}`">{{ t(`chat.toolStatus${message.toolStatus === 'returned' ? 'Returned' : message.toolStatus === 'executed' ? 'Executed' : 'Requested'}`) }}</i></div>
                <div v-for="(toolCall, toolIndex) in message.toolCalls" :key="toolCall.id || toolIndex" class="tool-call-item">
                  <code>{{ toolCall.function?.name || t('chat.unknownTool') }}</code><pre>{{ formatToolArguments(toolCall.function?.arguments) }}</pre>
                  <div v-if="toolCall.result" class="tool-result-preview"><span>{{ t('chat.toolResult') }}</span><pre>{{ formatToolArguments(toolCall.result) }}</pre></div>
                </div>
                <small>{{ t('chat.toolCallHint') }}</small>
              </div>
              <div v-if="message.role === 'tool'" class="tool-result-message">
                <div class="tool-result-message-heading"><span>TOOL</span><strong>{{ t('chat.toolResultReturned') }}</strong><code>{{ message.name || t('chat.unknownTool') }}</code></div>
                <pre>{{ formatToolArguments(message.content) }}</pre>
              </div>
              <details v-if="message.reasoning" class="reasoning-box"><summary>{{ t('chat.reasoning') }}</summary><pre>{{ message.reasoning }}</pre></details>
              <div v-if="message.role === 'assistant' && (message.content || message.reasoning)" class="message-actions">
                <button type="button" class="message-action" @click="copyMessage(message.content)">{{ copied ? t('chat.copied') : t('chat.copy') }}</button>
                <button v-if="index === state.messages.length - 1" type="button" class="message-action" :disabled="state.isSending" @click="regenerate">{{ t('chat.regenerate') }}</button>
              </div>
            </div>
          </article>
        </section>
      </main>

      <footer class="composer-wrap">
        <div v-if="state.error" class="chat-error" role="alert">
          <span>{{ state.error }}</span><button @click="state.error = ''" :title="t('chat.closeError')" :aria-label="t('chat.closeError')">&times;</button>
        </div>
        <div class="composer" :class="{ 'is-dragging': state.isDragging }" @dragenter.prevent="handleDragEnter" @dragover.prevent="state.isDragging = true" @dragleave.prevent="handleDragLeave" @drop.prevent="handleDrop">
          <div v-if="state.isDragging" class="drop-overlay"><strong>{{ t('chat.dropTitle') }}</strong><span>{{ t('chat.dropHint') }}</span></div>
          <input ref="imageInputEl" class="hidden-file-input" type="file" accept="image/*" multiple @change="handleFileChange($event, 'image')" />
          <input ref="videoInputEl" class="hidden-file-input" type="file" accept="video/*" @change="handleFileChange($event, 'video')" />

          <div v-if="state.attachments.length" class="pending-attachments">
            <div v-for="attachment in state.attachments" :key="attachment.id" class="pending-attachment">
              <img v-if="attachment.kind === 'image'" :src="attachment.previewUrl" :alt="attachment.name" />
              <video v-else :src="attachment.previewUrl" muted preload="metadata"></video>
              <div class="pending-file-info">
                <strong :title="attachment.name">{{ attachment.name }}</strong>
                <small>{{ attachment.kind === 'video' ? t('chat.videoFile') : t('chat.imageFile') }} &middot; {{ formatFileSize(attachment.size) }}</small>
              </div>
              <button type="button" @click="removeAttachment(attachment.id)" :title="t('chat.removeAttachment')" :aria-label="t('chat.removeAttachment')">&times;</button>
            </div>
          </div>

          <div v-if="state.attachments.length" class="attachment-prompts">
            <span>{{ t('chat.quickPrompt') }}</span>
            <button v-for="item in attachmentPrompts" :key="item.label" type="button" @click="applyQuickPrompt(item.prompt)">{{ item.label }}</button>
          </div>

          <textarea ref="textareaEl" v-model="state.prompt" :placeholder="state.attachments.length ? t('chat.mediaPlaceholder') : t('chat.placeholder')" rows="1" @input="resizeTextarea" @paste="handlePaste" @keydown.enter.exact.prevent="send"></textarea>
          <div v-if="state.testMode === 'tool'" class="test-mode-banner">
            <span><strong>TOOL</strong>{{ t('chat.toolTestEnabled') }}</span><button type="button" @click="disableTestMode">{{ t('chat.cancelToolTest') }}</button>
          </div>
          <div class="composer-toolbar">
            <div class="composer-left-actions">
              <div class="media-actions">
                <button type="button" class="media-button" :disabled="state.isSending || hasVideo" @click="openFilePicker('image')" :title="t('chat.addImage')">
                  <svg class="button-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2" /><circle cx="7" cy="8" r="1.3" /><path d="m5 14 3.3-3.2 2.2 2 1.8-1.7L15 14" /></svg><span>{{ t('chat.uploadImage') }}</span>
                </button>
                <button type="button" class="media-button" :disabled="state.isSending || state.attachments.length > 0" @click="openFilePicker('video')" :title="t('chat.addVideo')">
                  <svg class="button-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="5" width="10" height="10" rx="2" /><path d="m13 9 4-2v6l-4-2" /></svg><span>{{ t('chat.uploadVideo') }}</span>
                </button>
                <button type="button" class="media-button generation-button" :disabled="state.isSending" @click="useVideoGenerationPrompt" :title="t('chat.videoGenerateHint')">
                  <svg class="button-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M7 5.5v9l7-4.5-7-4.5Z" /><path d="M15.5 3v3M14 4.5h3" /></svg><span>{{ t('chat.videoGenerate') }}</span>
                </button>
              </div>
              <div class="model-picker">
                <span>{{ t('chat.model') }}</span>
                <select v-model="state.model" :disabled="state.models.length === 0 || state.isSending">
                  <option v-if="state.models.length === 0" value="">{{ t('chat.loadingModels') }}</option>
                  <optgroup v-for="group in groupedModels" :key="group.channel" :label="group.label">
                    <option v-for="opt in group.items" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
                  </optgroup>
                </select>
              </div>
            </div>
            <div class="send-actions">
              <span class="input-hint">{{ t('chat.inputHint') }}</span>
              <button v-if="state.isSending" class="stop-button" @click="stopGeneration"><span class="stop-square"></span>{{ t('chat.stop') }}</button>
              <button v-else class="send-button" :disabled="!canSend" @click="send">
                {{ t('chat.send') }}<svg class="button-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="m4 10 11-5-3.6 10-2.1-3.6L4 10Zm5.3 1.4L15 5" /></svg>
              </button>
            </div>
          </div>
          <div v-if="isVideoGenerationPrompt" class="video-generation-hint" :class="{ ready: selectedModelSupportsVideoGeneration }">
            <span><strong>{{ selectedModelSupportsVideoGeneration ? t('chat.videoModeReadyTitle') : t('chat.videoModeHintTitle') }}</strong>{{ selectedModelSupportsVideoGeneration ? t('chat.videoModeReadyText') : t('chat.videoModeUnavailableText') }}</span>
          </div>
          <div class="params-row">
            <button type="button" class="params-toggle" @click="showParams = !showParams">
              {{ showParams ? t('chat.hideParams') : t('chat.showParams') }}
            </button>
            <button type="button" class="params-toggle" :disabled="!state.messages.length" @click="exportConversationMarkdown">{{ t('chat.exportMarkdown') }}</button>
            <button type="button" class="params-toggle" :disabled="!state.messages.length" @click="exportConversationJson">{{ t('chat.exportJson') }}</button>
          </div>
          <div v-if="showParams" class="params-panel">
            <label class="param-field">
              <span>{{ t('chat.systemPrompt') }}</span>
              <textarea v-model="state.systemPrompt" rows="2" :placeholder="t('chat.systemPromptPlaceholder')"></textarea>
            </label>
            <div class="param-grid">
              <label class="param-field">
                <span>{{ t('chat.temperature') }}</span>
                <input v-model.number="state.temperature" type="number" min="0" max="2" step="0.1" placeholder="default" />
              </label>
              <label class="param-field">
                <span>{{ t('chat.maxTokens') }}</span>
                <input v-model.number="state.maxTokens" type="number" min="1" step="1" placeholder="default" />
              </label>
            </div>
          </div>
        </div>
        <p class="footer-hint">{{ t('chat.footerHint') }}</p>
      </footer>
        <div v-if="copied" class="copy-toast" role="status">{{ t('chat.copied') }}</div>
    </div>
  </AppShell>
</template>

<script setup>
import { reactive, ref, computed, nextTick, onMounted, onBeforeUnmount, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { mapChatModelOption, parseMessageContent, parseChatStreamPayload } from '../utils/chat-display.js'
import { renderMarkdown, codeFromCopyButton } from '../utils/markdown.js'
import AppShell from '../components/AppShell.vue'

const { t } = useI18n()
const messagesEl = ref(null)
const textareaEl = ref(null)
const imageInputEl = ref(null)
const videoInputEl = ref(null)
const copied = ref(false)
let activeController = null
let copiedTimer = null
let dragDepth = 0

const MAX_IMAGE_COUNT = 4
const MAX_IMAGE_SIZE = 20 * 1024 * 1024
const MAX_VIDEO_SIZE = 80 * 1024 * 1024
const MAX_TOTAL_SIZE = 90 * 1024 * 1024

const apiKey = localStorage.getItem('apiKey') || ''
const authHeaders = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` }
const ACTIVE_CONVERSATION_SNAPSHOT_KEY = 'qwenChatActiveConversation'
const LEGACY_CONVERSATION_ID_KEY = 'qwenChatConversationId'
const LEGACY_MESSAGES_KEY = 'qwenChatMessages'

const state = reactive({
  models: [], messages: [], attachments: [], history: [], prompt: '', model: '', conversationId: '',
  isSending: false, isDragging: false, historyOpen: false, historySearch: '', error: '', loadError: false, testMode: '',
  systemPrompt: '', temperature: null, maxTokens: null
})
const showParams = ref(false)

// 每张卡片一组预置问题：首条为原有主测问题，其余为实用补充；点击循环填入
const suggestionCursor = reactive({})
const promptList = (promptKey, extrasKey) => [t(promptKey), ...t(extrasKey).split('\n').map(item => item.trim()).filter(Boolean)]

const suggestions = computed(() => [
  { badge: 'CHAT', title: t('chat.suggestionCodeTitle'), description: t('chat.suggestionCodeDesc'), prompt: t('chat.suggestionCodePrompt'), prompts: promptList('chat.suggestionCodePrompt', 'chat.suggestionCodePrompts'), mode: '' },
  { badge: 'TEXT', title: t('chat.suggestionPlanTitle'), description: t('chat.suggestionPlanDesc'), prompt: t('chat.suggestionPlanPrompt'), prompts: promptList('chat.suggestionPlanPrompt', 'chat.suggestionPlanPrompts'), mode: '' },
  { badge: 'TOOL', title: t('chat.suggestionWriteTitle'), description: t('chat.suggestionWriteDesc'), prompt: t('chat.suggestionWritePrompt'), prompts: promptList('chat.suggestionWritePrompt', 'chat.suggestionWritePrompts'), mode: 'tool' },
  { badge: 'LOGIC', title: t('chat.suggestionLogicTitle'), description: t('chat.suggestionLogicDesc'), prompt: t('chat.suggestionLogicPrompt'), mode: '' },
  { badge: 'IMG', title: t('chat.suggestionImageTitle'), description: t('chat.suggestionImageDesc'), prompt: t('chat.imageDetailPrompt'), prompts: promptList('chat.imageDetailPrompt', 'chat.imageDetailPrompts'), mode: '', uploadKind: 'image' },
  { badge: 'OCR', title: t('chat.suggestionOcrTitle'), description: t('chat.suggestionOcrDesc'), prompt: t('chat.imageOcrPrompt'), prompts: promptList('chat.imageOcrPrompt', 'chat.imageOcrPrompts'), mode: '', uploadKind: 'image' },
  { badge: 'VIDEO', title: t('chat.suggestionVideoTitle'), description: t('chat.suggestionVideoDesc'), prompt: t('chat.videoSummaryPrompt'), prompts: promptList('chat.videoSummaryPrompt', 'chat.videoSummaryPrompts'), mode: '', uploadKind: 'video' },
  { badge: 'T2V', title: t('chat.suggestionVideoGenerationTitle'), description: t('chat.suggestionVideoGenerationDesc'), prompt: t('chat.videoGenerationPrompt'), prompts: promptList('chat.videoGenerationPrompt', 'chat.videoGenerationPrompts'), mode: 'video-generation' }
])

const suggestionGroups = computed(() => [
  { key: 'basic', label: t('chat.groupBasic'), items: suggestions.value.slice(0, 4) },
  { key: 'multimodal', label: t('chat.groupMultimodal'), items: suggestions.value.slice(4) }
])

const imagePrompts = computed(() => [
  { label: t('chat.promptImageDetail'), prompt: t('chat.imageDetailPrompt') },
  { label: t('chat.promptOcr'), prompt: t('chat.imageOcrPrompt') },
  { label: t('chat.promptChart'), prompt: t('chat.imageChartPrompt') },
  { label: t('chat.promptUiReview'), prompt: t('chat.imageUiPrompt') },
  { label: t('chat.promptError'), prompt: t('chat.imageErrorPrompt') }
])
const videoPrompts = computed(() => [
  { label: t('chat.promptVideoSummary'), prompt: t('chat.videoSummaryPrompt') },
  { label: t('chat.promptTimeline'), prompt: t('chat.videoTimelinePrompt') },
  { label: t('chat.promptScenes'), prompt: t('chat.videoScenesPrompt') },
  { label: t('chat.promptKeyInfo'), prompt: t('chat.videoKeyInfoPrompt') },
  { label: t('chat.promptRisk'), prompt: t('chat.videoRiskPrompt') }
])

const hasVideo = computed(() => state.attachments.some(item => item.kind === 'video'))
const attachmentPrompts = computed(() => hasVideo.value ? videoPrompts.value : imagePrompts.value)
const selectedModel = computed(() => state.models.find(item => item.value === state.model))
const PROVIDER_LABELS = { qwen: 'Qwen', kimi: 'Kimi', minimax: 'MiniMax', zai: 'z.ai', miora: 'Miora', alias: 'Alias' }
// Map a model id to its upstream channel. Keep in sync with the dispatch rules in src/routes/chat.js.
// The upstream-declared owner wins when the model list provides one: z.ai ships bare ids such as
// "x-preview-l" that carry no usable prefix, so prefix matching alone would mislabel them as Qwen.
const providerOfModel = model => {
  const listed = state.models.find(item => item.value === model)
  if (listed?.ownedBy && PROVIDER_LABELS[listed.ownedBy]) return listed.ownedBy
  if (listed?.ownedBy === 'alias') return 'alias'
  const normalized = String(model || '').trim().toLowerCase()
  if (/^miora[:\-]/.test(normalized)) return 'miora'
  if (/^kimi[:\-]/.test(normalized)) return 'kimi'
  if (/^minimax[:\-]/.test(normalized)) return 'minimax'
  if (/^zai[:\-]/.test(normalized) || /^glm/.test(normalized) || /^x-preview/.test(normalized)) return 'zai'
  return 'qwen'
}
const providerLabel = model => PROVIDER_LABELS[providerOfModel(model)] || PROVIDER_LABELS.qwen
// 模型下拉按通道分组（顺序固定，便于快速定位）
const groupedModels = computed(() => {
  const order = ['qwen', 'kimi', 'minimax', 'zai', 'miora']
  const map = new Map(order.map(channel => [channel, { channel, label: PROVIDER_LABELS[channel], items: [] }]))
  for (const item of state.models) {
    const channel = providerOfModel(item.value)
    if (!map.has(channel)) map.set(channel, { channel, label: channel, items: [] })
    map.get(channel).items.push(item)
  }
  const groups = order.map(channel => map.get(channel)).filter(group => group.items.length > 0)
  if (map.get('alias')?.items.length) groups.push(map.get('alias'))
  return groups
})
const providerInitial = model => providerLabel(model).charAt(0)
const selectedModelSupportsVideoGeneration = computed(() => selectedModel.value?.chatTypes?.includes('t2v') === true)
const isVideoGenerationPrompt = computed(() => /(?:\u751f\u6210|\u5236\u4f5c|\u521b\u5efa|\u505a).{0,16}(?:\u89c6\u9891|video)|(?:\u89c6\u9891|video).{0,16}(?:\u751f\u6210|\u5236\u4f5c|\u521b\u5efa)/i.test(state.prompt))
const canSend = computed(() => Boolean((state.prompt.trim() || state.attachments.length) && state.model && !state.isSending))
const filteredHistory = computed(() => {
  const keyword = state.historySearch.toLocaleLowerCase('zh-CN')
  if (!keyword) return state.history
  return state.history.filter(record => {
    const messageText = record.messages?.map(message => message.content || '').join(' ') || ''
    return `${record.title || ''} ${record.model || ''} ${messageText}`.toLocaleLowerCase('zh-CN').includes(keyword)
  })
})
const otherHistoryCount = computed(() => state.history.filter(record => record.id !== state.conversationId).length)
const createId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`

const scrollToBottom = async () => { await nextTick(); if (messagesEl.value) messagesEl.value.scrollTop = messagesEl.value.scrollHeight }
const resizeTextarea = () => {
  const element = textareaEl.value
  if (!element) return
  element.style.height = 'auto'
  element.style.height = `${Math.min(element.scrollHeight, 180)}px`
}
// 输入内容任何路径变化（发送清空/加载历史/填充建议）都在页面更新后再量高度：
// 同步调用会量到旧 DOM，导致发送长文本后输入框停留在撑大状态
watch(() => state.prompt, () => nextTick(resizeTextarea))
const openFilePicker = kind => kind === 'video' ? videoInputEl.value?.click() : imageInputEl.value?.click()
const openGeneratedMedia = (url) => {
  const opened = window.open(url, '_blank', 'noopener,noreferrer')
  if (opened) opened.opener = null
}
const closeHistory = () => { state.historyOpen = false; state.historySearch = '' }
const toggleHistory = () => { state.historyOpen ? closeHistory() : (state.historyOpen = true) }
const useSuggestion = (suggestion) => {
  // 多条预置问题循环填入：每次点击取下一条
  const list = suggestion.prompts?.length ? suggestion.prompts : [suggestion.prompt]
  const index = suggestionCursor[suggestion.badge] || 0
  state.prompt = list[index % list.length]
  suggestionCursor[suggestion.badge] = (index + 1) % list.length
  state.testMode = suggestion.mode === 'tool' ? 'tool' : suggestion.mode === 'video-generation' ? 'video-generation' : ''
  nextTick(() => { resizeTextarea(); suggestion.uploadKind ? openFilePicker(suggestion.uploadKind) : textareaEl.value?.focus() })
}
const suggestionActionLabel = (suggestion) => {
  const total = suggestion.prompts?.length || 1
  const base = suggestion.uploadKind ? t('chat.clickToUpload') : t('chat.clickToFill')
  return total > 1 ? `${base}（${(suggestionCursor[suggestion.badge] || 0) + 1}/${total}）` : base
}
const applyQuickPrompt = (prompt) => {
  state.prompt = prompt
  state.testMode = ''
  nextTick(() => { resizeTextarea(); textareaEl.value?.focus() })
}
const useVideoGenerationPrompt = () => {
  state.prompt = t('chat.videoGenerationPrompt')
  state.testMode = 'video-generation'
  nextTick(() => { resizeTextarea(); textareaEl.value?.focus() })
}
const regenerate = async () => {
  if (state.isSending) return
  let lastUserIndex = -1
  for (let i = state.messages.length - 1; i >= 0; i--) {
    if (state.messages[i].role === 'user') { lastUserIndex = i; break }
  }
  if (lastUserIndex === -1) return
  const requestMessages = buildRequestMessages(state.messages.slice(0, lastUserIndex + 1))
  const assistantMessage = { id: createId(), role: 'assistant', content: '', reasoning: '', toolCalls: [], toolStatus: '', model: state.model }
  state.messages.splice(lastUserIndex + 1)
  state.error = ''
  state.isSending = true
  try {
    state.messages.push(assistantMessage)
    activeController = new AbortController()
    await scrollToBottom()
    await requestCompletion({ messages: requestMessages, assistantMessage })
    if (!assistantMessage.content && !assistantMessage.reasoning && !assistantMessage.toolCalls.length) assistantMessage.content = t('chat.emptyReply')
  } catch (error) {
    if (error.name === 'AbortError') {
      if (!assistantMessage.content && !assistantMessage.toolCalls?.length) assistantMessage.content = t('chat.stoppedReply')
    } else {
      state.error = t('chat.sendFailed') + error.message
    }
  } finally {
    state.isSending = false
    activeController = null
    await scrollToBottom()
  }
}

const formatFileSize = (bytes = 0) => {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
const getFileKind = file => file.type?.startsWith('image/') ? 'image' : (file.type?.startsWith('video/') ? 'video' : '')
const revokePreview = attachment => { if (attachment?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(attachment.previewUrl) }

const addFiles = (fileList, requestedKind = '') => {
  const files = Array.from(fileList || [])
  if (!files.length) return
  const typedFiles = files.map(file => ({ file, kind: getFileKind(file) }))
  if (typedFiles.some(item => !item.kind || (requestedKind && item.kind !== requestedKind))) {
    state.error = t('chat.unsupportedFile'); return
  }
  const incomingKinds = new Set(typedFiles.map(item => item.kind))
  if (incomingKinds.size > 1) { state.error = t('chat.noMixedMedia'); return }
  const incomingKind = typedFiles[0].kind
  const existingKind = state.attachments[0]?.kind
  if (existingKind && existingKind !== incomingKind) { state.error = t('chat.noMixedMedia'); return }
  if (incomingKind === 'video' && (typedFiles.length > 1 || state.attachments.length > 0)) {
    state.error = t('chat.onlyOneVideo'); return
  }
  if (incomingKind === 'image' && state.attachments.length + typedFiles.length > MAX_IMAGE_COUNT) {
    state.error = t('chat.tooManyImages', { count: MAX_IMAGE_COUNT }); return
  }
  for (const { file, kind } of typedFiles) {
    const limit = kind === 'video' ? MAX_VIDEO_SIZE : MAX_IMAGE_SIZE
    if (file.size > limit) {
      state.error = kind === 'video'
        ? t('chat.videoTooLarge', { size: formatFileSize(MAX_VIDEO_SIZE) })
        : t('chat.imageTooLarge', { size: formatFileSize(MAX_IMAGE_SIZE) })
      return
    }
  }
  const totalSize = state.attachments.reduce((sum, item) => sum + item.size, 0) + typedFiles.reduce((sum, item) => sum + item.file.size, 0)
  if (totalSize > MAX_TOTAL_SIZE) { state.error = t('chat.totalTooLarge', { size: formatFileSize(MAX_TOTAL_SIZE) }); return }
  state.error = ''
  for (const { file, kind } of typedFiles) {
    state.attachments.push({
      id: createId(), name: file.name || (kind === 'image' ? 'clipboard-image.png' : 'video'),
      type: file.type, kind, size: file.size, file, previewUrl: URL.createObjectURL(file)
    })
  }
}

const handleFileChange = (event, kind) => { addFiles(event.target.files, kind); event.target.value = '' }
const handlePaste = (event) => {
  const imageFiles = Array.from(event.clipboardData?.files || []).filter(file => getFileKind(file) === 'image')
  if (!imageFiles.length) return
  event.preventDefault()
  addFiles(imageFiles, 'image')
}
const handleDragEnter = () => { dragDepth += 1; state.isDragging = true }
const handleDragLeave = () => { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) state.isDragging = false }
const handleDrop = (event) => { dragDepth = 0; state.isDragging = false; addFiles(event.dataTransfer?.files) }
const removeAttachment = (id) => {
  const index = state.attachments.findIndex(item => item.id === id)
  if (index < 0) return
  revokePreview(state.attachments[index])
  state.attachments.splice(index, 1)
}
const openAttachmentPreview = attachment => {
  if (attachment.previewUrl) window.open(attachment.previewUrl, '_blank', 'noopener,noreferrer')
}
// 对话导出：Markdown / JSON（含角色、模型、推理、工具调用）
const downloadTextFile = (content, filename, mime) => {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  setTimeout(() => { document.body.removeChild(link); URL.revokeObjectURL(url) }, 100)
}

const conversationFilename = (ext) => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  return `qwen2api-chat-${stamp}.${ext}`
}

const exportConversationMarkdown = () => {
  const lines = [`# ${t('chat.exportTitle')}`, '']
  for (const message of state.messages) {
    const role = message.role === 'user' ? t('chat.you') : (message.role === 'tool' ? `TOOL(${message.name || ''})` : providerLabel(message.model))
    lines.push(`## ${role}`)
    if (message.reasoning) lines.push(`> ${t('chat.reasoning')}:\n>\n> ${String(message.reasoning).replace(/\n/g, '\n> ')}`)
    if (message.content) lines.push(message.content)
    if (message.toolCalls?.length) {
      for (const call of message.toolCalls) {
        lines.push(`- tool_call \`${call.function?.name || ''}\`: \`${call.function?.arguments || ''}\``)
      }
    }
    lines.push('')
  }
  downloadTextFile(lines.join('\n'), conversationFilename('md'), 'text/markdown;charset=utf-8')
}

const exportConversationJson = () => {
  const payload = {
    exportedAt: new Date().toISOString(),
    conversationId: state.conversationId,
    model: state.model,
    messages: serializeMessages(state.messages)
  }
  downloadTextFile(JSON.stringify(payload, null, 2), conversationFilename('json'), 'application/json;charset=utf-8')
}

const formatHistoryTime = timestamp => {
  if (!timestamp) return ''
  try { return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp)) } catch (error) { return '' }
}
const clearChat = () => {
  if ((state.messages.length || state.attachments.length) && !window.confirm(t('chat.clearConfirm'))) return
  persistCurrentConversation()
  state.messages.forEach(message => message.attachments?.forEach(revokePreview))
  state.attachments.forEach(revokePreview)
  state.messages = []
  state.attachments = []
  state.prompt = ''
  state.error = ''
  state.testMode = ''
  state.conversationId = createId()
  writeActiveConversationSnapshot()
  state.historyOpen = false
  nextTick(() => {
    resizeTextarea()
    textareaEl.value?.focus()
  })
}
const disableTestMode = () => { state.testMode = '' }
const stopGeneration = () => { activeController?.abort() }
const copyMessage = async (content) => {
  try { await navigator.clipboard.writeText(content) }
  catch (error) {
    const node = document.createElement('textarea')
    node.value = content; document.body.appendChild(node); node.select(); document.execCommand('copy'); node.remove()
  }
  copied.value = true
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => { copied.value = false }, 1800)
}

// Markdown 代码块复制按钮（事件委托，流式渲染出的按钮无需逐个绑定）
const handleMarkdownClick = async (event) => {
  const button = event.target?.closest?.('.code-copy')
  if (!button) return
  const code = codeFromCopyButton(button)
  if (!code) return
  try { await navigator.clipboard.writeText(code) }
  catch (error) {
    const node = document.createElement('textarea')
    node.value = code; document.body.appendChild(node); node.select(); document.execCommand('copy'); node.remove()
  }
  button.classList.add('copied')
  button.textContent = t('chat.copied')
  setTimeout(() => { button.classList.remove('copied'); button.textContent = t('chat.copy') }, 1500)
}
const formatToolArguments = (value) => {
  if (!value) return '{}'
  try { return JSON.stringify(typeof value === 'string' ? JSON.parse(value) : value, null, 2) } catch (error) { return String(value) }
}
const toolDefinition = {
  type: 'function',
  function: {
    name: 'get_current_time',
    description: '获取指定 IANA 时区的当前日期与时间',
    parameters: {
      type: 'object',
      properties: { timezone: { type: 'string', description: 'IANA 时区名，例如 Asia/Shanghai' } },
      required: ['timezone'], additionalProperties: false
    }
  }
}
const mergeDeltaText = (current = '', incoming = '') => {
  if (!incoming) return current
  if (!current || incoming.startsWith(current)) return incoming
  return current + incoming
}
const applyToolCallDelta = (assistantMessage, callDelta) => {
  const index = Number(callDelta.index || 0)
  if (!assistantMessage.toolCalls[index]) {
    assistantMessage.toolCalls[index] = { id: callDelta.id || '', type: callDelta.type || 'function', function: { name: '', arguments: '' } }
  }
  const target = assistantMessage.toolCalls[index]
  if (callDelta.id) target.id = callDelta.id
  if (callDelta.type) target.type = callDelta.type
  if (callDelta.function?.name) target.function.name = mergeDeltaText(target.function.name, callDelta.function.name)
  if (callDelta.function?.arguments) target.function.arguments = mergeDeltaText(target.function.arguments, callDelta.function.arguments)
}
const buildRequestMessages = messages => messages.map(message => {
  if (message.role === 'assistant') {
    const toolCalls = (message.toolCalls || []).filter(call => call?.function?.name).map(call => ({
      id: call.id || createId(), type: call.type || 'function', function: {
        name: call.function.name, arguments: call.function.arguments || '{}'
      }
    }))
    return {
      role: 'assistant', content: message.content || null,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {})
    }
  }
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, name: message.name, content: message.content || '{}' }
  }
  return { role: message.role, content: message.apiContent || message.content }
})
const executeCurrentTimeTool = (rawArguments) => {
  let args = {}
  try { args = typeof rawArguments === 'string' ? JSON.parse(rawArguments || '{}') : (rawArguments || {}) } catch (error) {
    return { ok: false, error: '工具参数不是合法 JSON', received: rawArguments || '' }
  }
  const timezone = typeof args.timezone === 'string' && args.timezone.trim() ? args.timezone.trim() : 'Asia/Shanghai'
  try {
    const date = new Date()
    const formatted = new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, dateStyle: 'full', timeStyle: 'long' }).format(date)
    return { ok: true, timezone, datetime: formatted, iso: date.toISOString() }
  } catch (error) {
    return { ok: false, timezone, error: '无法识别的 IANA 时区，请使用类似 Asia/Shanghai 的格式' }
  }
}
const executeToolCalls = (assistantMessage) => (assistantMessage.toolCalls || []).map(toolCall => {
  const result = toolCall.function?.name === 'get_current_time'
    ? executeCurrentTimeTool(toolCall.function.arguments)
    : { ok: false, error: `当前测试台不支持该工具：${toolCall.function?.name || 'unknown'}` }
  toolCall.result = JSON.stringify(result)
  return { toolCallId: toolCall.id, name: toolCall.function?.name || 'unknown', content: toolCall.result }
})
const extractResponseError = async (response) => {
  try {
    const data = await response.json()
    return data.error?.message || data.error || data.message || `${response.status} ${response.statusText}`
  } catch (error) { return `${response.status} ${response.statusText}` }
}

const consumeSse = async (response, assistantMessage) => {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const consumeBlock = (block) => {
    const dataLines = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart())
    if (!dataLines.length) return
    const payload = dataLines.join('\n')
    const parsed = parseChatStreamPayload(payload)
    if (!parsed) return
    for (const choice of parsed.choices || []) {
        const delta = choice.delta || {}
        if (delta.content) assistantMessage.content += delta.content
        if (delta.reasoning_content) assistantMessage.reasoning += delta.reasoning_content
        for (const callDelta of delta.tool_calls || []) applyToolCallDelta(assistantMessage, callDelta)
    }
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const blocks = buffer.split(/\r?\n\r?\n/)
    buffer = blocks.pop() || ''
    blocks.forEach(consumeBlock)
    await scrollToBottom()
  }
  buffer += decoder.decode()
  if (buffer.trim()) consumeBlock(buffer)
}

const readAsDataUrl = file => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(reader.result)
  reader.onerror = () => reject(new Error(t('chat.fileReadFailed')))
  reader.readAsDataURL(file)
})
const buildMediaContent = async (attachments, prompt) => {
  const content = [{ type: 'text', text: prompt }]
  for (const attachment of attachments) {
    const dataUrl = await readAsDataUrl(attachment.file)
    content.push(attachment.kind === 'video'
      ? { type: 'video_url', video_url: { url: dataUrl } }
      : { type: 'image_url', image_url: { url: dataUrl } })
  }
  return content
}

const requestCompletion = async ({ messages, assistantMessage, includeTools = false, toolChoice, chatType }) => {
  const requestBody = { model: state.model, messages, stream: true }
  if (state.systemPrompt.trim()) {
    requestBody.messages = [{ role: 'system', content: state.systemPrompt.trim() }, ...messages]
  }
  if (Number.isFinite(state.temperature) && state.temperature !== null) requestBody.temperature = state.temperature
  if (Number.isFinite(state.maxTokens) && state.maxTokens !== null) requestBody.max_tokens = state.maxTokens
  if (chatType) requestBody.chat_type = chatType
  if (includeTools) {
    requestBody.tools = [toolDefinition]
    if (toolChoice) requestBody.tool_choice = toolChoice
  }
  const response = await fetch('/v1/chat/completions', {
    method: 'POST',
    headers: { ...authHeaders, 'X-Qwen-Conversation-Id': state.conversationId },
    signal: activeController.signal,
    body: JSON.stringify({ ...requestBody, conversation_id: state.conversationId })
  })
  if (!response.ok) throw new Error(await extractResponseError(response))
  if (!response.body) throw new Error(t('chat.emptyStream'))
  await consumeSse(response, assistantMessage)
}

const send = async () => {
  if (!canSend.value) return
  const selectedAttachments = [...state.attachments]
  const defaultPrompt = selectedAttachments[0]?.kind === 'video' ? t('chat.videoSummaryPrompt') : t('chat.imageDetailPrompt')
  const prompt = state.prompt.trim() || defaultPrompt
  const testMode = state.testMode
  if (testMode === 'video-generation' && !selectedModelSupportsVideoGeneration.value) {
    state.error = t('chat.videoModelUnavailable')
    return
  }
  let assistantMessage = null
  state.error = ''
  state.isSending = true
  try {
    const apiContent = selectedAttachments.length ? await buildMediaContent(selectedAttachments, prompt) : prompt
    const userMessage = {
      id: createId(), role: 'user', content: prompt, reasoning: '', apiContent,
      attachments: selectedAttachments.map(({ id, name, type, kind, size, previewUrl }) => ({ id, name, type, kind, size, previewUrl }))
    }
    state.messages.push(userMessage)
    state.attachments = []
    state.prompt = ''
    state.testMode = ''
    resizeTextarea()

    assistantMessage = { id: createId(), role: 'assistant', content: '', reasoning: '', toolCalls: [], toolStatus: testMode === 'tool' ? 'requested' : '', model: state.model }
    const firstRequestMessages = buildRequestMessages(state.messages)
    state.messages.push(assistantMessage)
    activeController = new AbortController()
    await scrollToBottom()
    await requestCompletion({
      messages: firstRequestMessages,
      assistantMessage,
      includeTools: testMode === 'tool',
      toolChoice: testMode === 'tool' ? 'required' : undefined,
      chatType: testMode === 'video-generation' ? 't2v' : undefined
    })

    if (testMode === 'tool' && assistantMessage.toolCalls.length) {
      const toolResults = executeToolCalls(assistantMessage)
      assistantMessage.toolStatus = 'executed'
      assistantMessage.toolResults = toolResults
      for (const result of toolResults) {
        state.messages.push({
          id: createId(), role: 'tool', content: result.content, name: result.name,
          toolCallId: result.toolCallId, reasoning: '', toolStatus: 'returned'
        })
      }
      assistantMessage.toolStatus = 'returned'
      const finalAssistantMessage = { id: createId(), role: 'assistant', content: '', reasoning: '', toolCalls: [], model: state.model }
      state.messages.push(finalAssistantMessage)
      await scrollToBottom()
      await requestCompletion({
        messages: buildRequestMessages(state.messages.slice(0, -1)),
        assistantMessage: finalAssistantMessage
      })
      assistantMessage = finalAssistantMessage
    }

    if (!assistantMessage.content && !assistantMessage.reasoning && !assistantMessage.toolCalls.length) assistantMessage.content = t('chat.emptyReply')
  } catch (error) {
    if (error.name === 'AbortError') {
      if (assistantMessage && !assistantMessage.content && !assistantMessage.toolCalls?.length) assistantMessage.content = t('chat.stoppedReply')
    } else {
      state.error = t('chat.sendFailed') + error.message
      if (assistantMessage && !assistantMessage.content && !assistantMessage.reasoning && !assistantMessage.toolCalls?.length) {
        state.messages = state.messages.filter(message => message.id !== assistantMessage.id)
      }
    }
  } finally {
    state.isSending = false
    activeController = null
    await scrollToBottom()
  }
}

const loadModels = async () => {
  try {
    const response = await fetch('/v1/models', { headers: { 'Authorization': `Bearer ${apiKey}` } })
    if (!response.ok) throw new Error(await extractResponseError(response))
    const { data = [] } = await response.json()
    state.models = data.map(mapChatModelOption).filter(item => item.value)
    const storedModel = sessionStorage.getItem('qwenChatModel')
    const storedOption = state.models.find(item => item.value === storedModel)
    state.model = storedOption?.value || state.models[0]?.value || ''
    state.loadError = false
  } catch (error) {
    state.loadError = true
    state.error = t('chat.modelsFailed') + error.message
  }
}

const serializeMessages = messages => messages.map(message => ({
  id: message.id, role: message.role, content: message.content, reasoning: message.reasoning,
  model: message.model,
  name: message.name, toolCallId: message.toolCallId, toolStatus: message.toolStatus,
  toolCalls: message.toolCalls, toolResults: message.toolResults,
  attachments: message.attachments?.map(({ id, name, type, kind, size }) => ({ id, name, type, kind, size })) || []
}))
const getHistoryTitle = messages => {
  const firstUserMessage = messages.find(message => message.role === 'user' && message.content?.trim())
  const title = firstUserMessage?.content?.replace(/\s+/g, ' ').trim()
  return title ? (title.length > 34 ? `${title.slice(0, 34)}\u2026` : title) : t('chat.untitledConversation')
}
const loadHistory = () => {
  try {
    const stored = JSON.parse(localStorage.getItem('qwenChatHistory') || '[]')
    state.history = Array.isArray(stored) ? stored.filter(item => item?.id && Array.isArray(item.messages)) : []
  } catch (error) {
    localStorage.removeItem('qwenChatHistory')
    state.history = []
  }
}
const readStoredSnapshot = () => {
  try {
    const stored = JSON.parse(sessionStorage.getItem(ACTIVE_CONVERSATION_SNAPSHOT_KEY) || 'null')
    if (!stored || stored.version !== 1 || typeof stored.conversationId !== 'string' || !Array.isArray(stored.messages)) return null
    return stored
  } catch (error) {
    sessionStorage.removeItem(ACTIVE_CONVERSATION_SNAPSHOT_KEY)
    return null
  }
}
const readLegacyConversationId = () => sessionStorage.getItem(LEGACY_CONVERSATION_ID_KEY) || ''
const readLegacyMessages = () => {
  try {
    const stored = JSON.parse(sessionStorage.getItem(LEGACY_MESSAGES_KEY) || '[]')
    return Array.isArray(stored) ? stored : []
  } catch (error) {
    sessionStorage.removeItem(LEGACY_MESSAGES_KEY)
    return []
  }
}
const writeActiveConversationSnapshot = (conversationId = state.conversationId, messages = state.messages) => {
  if (!conversationId) return
  const serialized = serializeMessages(messages)
  const snapshot = { version: 1, conversationId, messages: serialized, updatedAt: Date.now() }
  sessionStorage.setItem(ACTIVE_CONVERSATION_SNAPSHOT_KEY, JSON.stringify(snapshot))
  // Keep the old keys synchronized for one-release compatibility, but never use them without the matching ID.
  sessionStorage.setItem(LEGACY_CONVERSATION_ID_KEY, conversationId)
  if (serialized.length) sessionStorage.setItem(LEGACY_MESSAGES_KEY, JSON.stringify(serialized))
  else sessionStorage.removeItem(LEGACY_MESSAGES_KEY)
}
const restoreActiveConversation = () => {
  const snapshot = readStoredSnapshot()
  const historyRecord = state.history.find(record => record.id === state.conversationId)
  let restoredMessages = []

  if (snapshot?.conversationId === state.conversationId) {
    restoredMessages = snapshot.messages
  } else if (!snapshot) {
    // Migrate only when the legacy message key carries the exact same conversation ID.
    const legacyId = readLegacyConversationId()
    if (legacyId === state.conversationId) restoredMessages = readLegacyMessages()
    else if (historyRecord) restoredMessages = historyRecord.messages || []
  } else if (historyRecord && snapshot.conversationId !== state.conversationId) {
    // A snapshot for another conversation must never win over the selected history record.
    restoredMessages = historyRecord.messages || []
  }

  state.messages = JSON.parse(JSON.stringify(restoredMessages))
  if (historyRecord?.model) state.model = historyRecord.model
  writeActiveConversationSnapshot()
}
const persistCurrentConversation = () => {
  if (!state.conversationId) return
  const serialized = serializeMessages(state.messages)
  writeActiveConversationSnapshot(state.conversationId, serialized)
  if (!serialized.length) return
  const record = {
    id: state.conversationId,
    title: getHistoryTitle(state.messages),
    updatedAt: Date.now(),
    messageCount: serialized.length,
    model: state.model,
    messages: serialized
  }
  state.history = [record, ...state.history.filter(item => item.id !== record.id)].slice(0, 30)
  localStorage.setItem('qwenChatHistory', JSON.stringify(state.history))
}
const loadConversation = record => {
  if (!record?.messages || state.isSending) return
  state.messages.forEach(message => message.attachments?.forEach(revokePreview))
  state.attachments.forEach(revokePreview)
  state.messages = JSON.parse(JSON.stringify(record.messages))
  state.attachments = []
  state.prompt = ''
  state.error = ''
  state.testMode = ''
  state.conversationId = record.id
  if (record.model && state.models.some(item => item.value === record.model)) state.model = record.model
  writeActiveConversationSnapshot()
  closeHistory()
  nextTick(async () => { resizeTextarea(); await scrollToBottom() })
}
const resetActiveConversation = () => {
  state.messages.forEach(message => message.attachments?.forEach(revokePreview))
  state.attachments.forEach(revokePreview)
  state.messages = []
  state.attachments = []
  state.prompt = ''
  state.error = ''
  state.testMode = ''
  state.conversationId = createId()
  writeActiveConversationSnapshot()
  nextTick(resizeTextarea)
}
const removeHistory = id => {
  const record = state.history.find(item => item.id === id)
  if (!record || !window.confirm(t('chat.deleteHistoryConfirm', { title: record.title }))) return
  state.history = state.history.filter(item => item.id !== id)
  localStorage.setItem('qwenChatHistory', JSON.stringify(state.history))
  if (id === state.conversationId) resetActiveConversation()
}
const clearHistory = () => {
  if (!window.confirm(t('chat.clearHistoryConfirm'))) return
  state.history = state.history.filter(item => item.id === state.conversationId)
  localStorage.setItem('qwenChatHistory', JSON.stringify(state.history))
}
watch(() => state.messages, () => {
  persistCurrentConversation()
}, { deep: true })
watch(() => state.model, model => { if (model) sessionStorage.setItem('qwenChatModel', model) })
watch(() => state.historyOpen, open => document.body.classList.toggle('chat-history-open', open))
const handleGlobalKeydown = event => { if (event.key === 'Escape' && state.historyOpen) closeHistory() }

onMounted(async () => {
  document.addEventListener('keydown', handleGlobalKeydown)
  messagesEl.value?.addEventListener('click', handleMarkdownClick)
  const snapshot = readStoredSnapshot()
  state.conversationId = snapshot?.conversationId || readLegacyConversationId() || createId()
  loadHistory()
  restoreActiveConversation()
  await loadModels()
  await scrollToBottom()
  textareaEl.value?.focus()
})
onBeforeUnmount(() => {
  // Route navigation destroys this component. Preserve streamed text before aborting the request.
  const latestAssistantMessage = [...state.messages].reverse().find(message => message.role === 'assistant')
  if (state.isSending && latestAssistantMessage && !latestAssistantMessage.content && !latestAssistantMessage.reasoning && !latestAssistantMessage.toolCalls?.length) {
    latestAssistantMessage.content = t('chat.stoppedReply')
  }
  persistCurrentConversation()
  document.removeEventListener('keydown', handleGlobalKeydown)
  messagesEl.value?.removeEventListener('click', handleMarkdownClick)
  document.body.classList.remove('chat-history-open')
  activeController?.abort()
  state.attachments.forEach(revokePreview)
  state.messages.forEach(message => message.attachments?.forEach(revokePreview))
  if (copiedTimer) clearTimeout(copiedTimer)
})
</script>

<style scoped>
.chat-page {
  height: 100%;
  min-height: 0;
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  color: #172033;
}

.status-dot {
  width: 0.45rem;
  height: 0.45rem;
  border-radius: 50%;
}

.dot-ok { background: #10b981; }
.dot-bad { background: #f43f5e; }

.history-count {
  display: grid;
  min-width: 1.15rem;
  height: 1.15rem;
  padding: 0 0.25rem;
  place-items: center;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.22);
  font-size: 0.75rem;
}

.btn-soft .history-count { color: #4338ca; background: #e0e7ff; }

.send-button,
.stop-button {
  border: 0;
  cursor: pointer;
  transition: transform 0.18s ease, box-shadow 0.18s ease, opacity 0.18s ease;
}

.button-icon {
  width: 1rem;
  height: 1rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.send-button:hover:not(:disabled),
.stop-button:hover {
  transform: translateY(-1px);
}

.welcome-orb {
  display: grid;
  place-items: center;
  color: white;
  background: linear-gradient(135deg, #2563eb, #7c3aed);
  box-shadow: 0 10px 24px rgba(79, 70, 229, 0.28);
}

:global(body.chat-history-open) { overflow: hidden; }
.history-layer {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  justify-content: flex-end;
  background: rgba(15, 23, 42, 0.42);
  backdrop-filter: blur(3px);
}
.history-drawer {
  width: min(430px, calc(100vw - 2rem));
  height: 100%;
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  color: #172033;
  background: #f8fafc;
  border-left: 1px solid rgba(148, 163, 184, 0.3);
  box-shadow: -24px 0 64px rgba(15, 23, 42, 0.2);
  overflow: hidden;
}
.history-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.25rem 1.25rem 1rem;
  border-bottom: 1px solid #e2e8f0;
  background: rgba(255, 255, 255, 0.94);
}
.history-heading { display: flex; align-items: center; gap: 0.8rem; min-width: 0; }
.history-heading-icon {
  width: 2.5rem;
  height: 2.5rem;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border-radius: 0.8rem;
  color: #4f46e5;
  background: #eef2ff;
}
.history-heading-icon svg,
.drawer-close svg,
.history-search svg,
.new-chat-button svg,
.history-delete svg {
  width: 1.1rem;
  height: 1.1rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.history-heading div { min-width: 0; display: flex; flex-direction: column; }
.history-heading strong { font-size: 1rem; }
.history-heading small { margin-top: 0.25rem; color: #64748b; font-size: 0.75rem; line-height: 1.45; }
.drawer-close {
  width: 2.25rem;
  height: 2.25rem;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 0.7rem;
  color: #64748b;
  background: transparent;
  cursor: pointer;
}
.drawer-close:hover { color: #0f172a; background: #f1f5f9; }
.history-tools { display: grid; gap: 0.7rem; padding: 1rem 1.1rem 0.85rem; }
.new-chat-button {
  min-height: 2.65rem;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  border: 0;
  border-radius: 0.8rem;
  color: white;
  background: linear-gradient(135deg, #2563eb, #6366f1);
  box-shadow: 0 8px 18px rgba(79, 70, 229, 0.2);
  cursor: pointer;
  font: inherit;
  font-size: 0.82rem;
  font-weight: 800;
}
.new-chat-button:hover:not(:disabled) { filter: brightness(1.04); transform: translateY(-1px); }
.new-chat-button:disabled,
.clear-history-button:disabled,
.history-delete:disabled,
.history-item-main:disabled { cursor: not-allowed; opacity: 0.5; }
.history-search {
  height: 2.55rem;
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0 0.75rem;
  border: 1px solid #dbe3ee;
  border-radius: 0.75rem;
  color: #94a3b8;
  background: white;
}
.history-search:focus-within { border-color: #818cf8; box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.1); }
.history-search input { width: 100%; min-width: 0; border: 0; outline: 0; color: #1e293b; background: transparent; font: inherit; font-size: 0.8rem; }
.history-search input::placeholder { color: #94a3b8; }
.history-list {
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  padding: 0.15rem 1.1rem 1rem;
  scrollbar-width: thin;
  scrollbar-color: #cbd5e1 transparent;
}
.history-item {
  position: relative;
  display: flex;
  align-items: stretch;
  gap: 0.35rem;
  min-width: 0;
  border: 1px solid #e2e8f0;
  border-radius: 0.85rem;
  background: white;
  transition: border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
}
.history-item:hover { border-color: #c7d2fe; box-shadow: 0 7px 20px rgba(30, 41, 59, 0.07); }
.history-item.current { border-color: #a5b4fc; background: linear-gradient(135deg, #eef2ff, #fff); }
.history-item-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.55rem;
  padding: 0.85rem 0.45rem 0.85rem 0.9rem;
  border: 0;
  text-align: left;
  color: inherit;
  background: transparent;
  cursor: pointer;
  font: inherit;
}
.history-item-title { min-width: 0; display: flex; align-items: center; gap: 0.5rem; }
.history-item-title strong { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.82rem; }
.history-item-title i {
  flex: 0 0 auto;
  padding: 0.15rem 0.38rem;
  border-radius: 999px;
  color: #4338ca;
  background: #e0e7ff;
  font-size: 0.75rem;
  font-style: normal;
  font-weight: 800;
}
.history-item-main small { display: flex; flex-wrap: wrap; gap: 0.3rem 0.55rem; color: #64748b; font-size: 0.75rem; }
.history-item-main small span + span::before { content: '?'; margin-right: 0.55rem; color: #cbd5e1; }
.history-delete {
  width: 2.15rem;
  flex: 0 0 auto;
  align-self: center;
  display: grid;
  place-items: center;
  margin-right: 0.45rem;
  aspect-ratio: 1;
  border: 0;
  border-radius: 0.65rem;
  color: #94a3b8;
  background: transparent;
  cursor: pointer;
}
.history-delete:hover:not(:disabled) { color: #dc2626; background: #fef2f2; }
.history-empty {
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  color: #64748b;
  text-align: center;
}
.history-empty-icon {
  width: 3rem;
  height: 3rem;
  display: grid;
  place-items: center;
  margin-bottom: 0.8rem;
  border-radius: 1rem;
  color: #4f46e5;
  background: #eef2ff;
  font-size: 1.05rem;
  font-weight: 900;
}
.history-empty strong { color: #334155; font-size: 0.88rem; }
.history-empty small { max-width: 15rem; margin-top: 0.4rem; font-size: 0.75rem; line-height: 1.55; }
.history-search-empty .history-empty-icon { color: #64748b; background: #f1f5f9; }
.history-drawer-foot {
  min-height: 4rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.85rem 1.1rem;
  border-top: 1px solid #e2e8f0;
  color: #94a3b8;
  background: white;
  font-size: 0.75rem;
}
.clear-history-button {
  border: 0;
  padding: 0.45rem 0.6rem;
  border-radius: 0.6rem;
  color: #b91c1c;
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: 0.7rem;
  font-weight: 700;
}
.clear-history-button:hover:not(:disabled) { background: #fef2f2; }
.history-panel-enter-active,
.history-panel-leave-active { transition: background 0.22s ease, backdrop-filter 0.22s ease; }
.history-panel-enter-active .history-drawer,
.history-panel-leave-active .history-drawer { transition: transform 0.22s ease; }
.history-panel-enter-from,
.history-panel-leave-to { background: rgba(15, 23, 42, 0); backdrop-filter: blur(0); }
.history-panel-enter-from .history-drawer,
.history-panel-leave-to .history-drawer { transform: translateX(100%); }

.message-stage {
  overflow-y: auto;
  scroll-behavior: smooth;
  padding: clamp(1.2rem, 3vw, 2.5rem) 1rem 2rem;
}

.welcome-panel,
.message-list {
  width: min(920px, 100%);
  margin: 0 auto;
}

.welcome-panel {
  min-height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 1.5rem;
  padding: 1rem 0 1.5rem;
}

.welcome-head {
  display: flex;
  align-items: center;
  gap: 1rem;
}

.welcome-orb {
  flex: none;
  width: 3.25rem;
  height: 3.25rem;
  border-radius: 1.1rem;
  font-size: 1.35rem;
  font-weight: 800;
}

.welcome-copy {
  min-width: 0;
}

.welcome-kicker {
  color: #4f46e5;
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.welcome-panel h1 {
  margin-top: 0.15rem;
  font-size: clamp(1.35rem, 2.6vw, 1.75rem);
  font-weight: 700;
  letter-spacing: -0.02em;
  color: #0f172a;
}

.welcome-description {
  margin-top: 0.35rem;
  color: #64748b;
  font-size: 0.85rem;
  line-height: 1.65;
}

.suggestion-group {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
}

.suggestion-group-hd {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.suggestion-group-title {
  color: #64748b;
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  white-space: nowrap;
}

.suggestion-group-rule {
  flex: 1;
  height: 1px;
  background: linear-gradient(90deg, rgba(148, 163, 184, 0.35), rgba(148, 163, 184, 0));
}

.suggestion-grid {
  width: 100%;
  display: grid;
  gap: 0.75rem;
}

.suggestion-grid.cols-3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.suggestion-grid.cols-4 {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.suggestion-card {
  min-height: 118px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  text-align: left;
  padding: 1rem;
  border: 1px solid rgba(148, 163, 184, 0.25);
  border-radius: 1rem;
  background: rgba(255, 255, 255, 0.72);
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.05);
  transition: transform 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease;
}

.suggestion-card:hover {
  transform: translateY(-3px);
  border-color: #a5b4fc;
  box-shadow: 0 14px 34px rgba(79, 70, 229, 0.12);
}

.suggestion-icon {
  min-width: 2.25rem;
  height: 2.25rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 0.55rem;
  border: 1px solid #c7d2fe;
  border-radius: 0.7rem;
  color: #4338ca;
  background: #eef2ff;
  font-size: 0.75rem;
  font-weight: 900;
  letter-spacing: 0.04em;
}
.suggestion-card strong { margin-top: 0.65rem; color: #1e293b; font-size: 0.9rem; }
.suggestion-card small { margin-top: 0.4rem; color: #64748b; line-height: 1.5; }
.suggestion-action { margin-top: auto; padding-top: 0.7rem; color: #4f46e5; font-size: 0.75rem; font-weight: 700; }

.message-list { display: flex; flex-direction: column; gap: 1.35rem; }
.message-row { display: flex; align-items: flex-start; gap: 0.75rem; }
.role-user { flex-direction: row-reverse; }

.message-avatar {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 2.1rem;
  height: 2.1rem;
  border-radius: 0.75rem;
  color: #4338ca;
  background: #eef2ff;
  font-size: 0.75rem;
  font-weight: 900;
  border: 1px solid #c7d2fe;
}

.role-user .message-avatar { color: white; background: #2563eb; border-color: #2563eb; }
.message-card { max-width: min(78%, 720px); }
.message-meta { display: flex; align-items: center; gap: 0.7rem; margin: 0 0.2rem 0.35rem; color: #64748b; font-size: 0.75rem; font-weight: 700; }
.role-user .message-meta { justify-content: flex-end; }
.copy-message { flex-shrink: 0; white-space: nowrap; border: 0; color: #94a3b8; background: transparent; cursor: pointer; font-size: 0.7rem; }
.copy-message:hover { color: #2563eb; }

.message-content {
  overflow-wrap: anywhere;
  padding: 0.9rem 1rem;
  border: 1px solid rgba(148, 163, 184, 0.2);
  border-radius: 0.35rem 1rem 1rem 1rem;
  color: #263244;
  background: rgba(255, 255, 255, 0.82);
  box-shadow: 0 8px 26px rgba(15, 23, 42, 0.05);
  line-height: 1.72;
  font-size: 0.94rem;
}

.role-user .message-content { color: white; background: linear-gradient(135deg, #2563eb, #4f46e5); border-color: transparent; border-radius: 1rem 0.35rem 1rem 1rem; }

.message-text { white-space: pre-wrap; }
.message-text:empty { display: none; }

/* ===== 助手消息便捷操作条 ===== */
.message-actions { display: flex; justify-content: flex-end; gap: 0.4rem; margin-top: 0.55rem; padding-top: 0.45rem; border-top: 1px dashed rgba(148, 163, 184, 0.35); }
.message-action { padding: 0.15rem 0.55rem; border: 1px solid rgba(148, 163, 184, 0.35); border-radius: 0.45rem; color: #64748b; background: rgba(255, 255, 255, 0.6); cursor: pointer; font-size: 0.75rem; transition: color 0.15s, border-color 0.15s, background 0.15s; }
.message-action:hover:not(:disabled) { color: #2563eb; border-color: rgba(37, 99, 235, 0.5); background: rgba(37, 99, 235, 0.06); }
.message-action:disabled { opacity: 0.5; cursor: default; }

.generated-media { overflow: hidden; margin: 0.7rem 0; border: 1px solid rgba(99, 102, 241, 0.2); border-radius: 0.95rem; background: #f8fafc; white-space: normal; }
.generated-media:first-child { margin-top: 0; }
.generated-media:last-child { margin-bottom: 0; }
.generated-media img { width: 100%; max-height: 560px; display: block; object-fit: contain; background: linear-gradient(135deg, #eef2ff, #f8fafc); cursor: zoom-in; }
.generated-media video { width: 100%; max-height: 560px; display: block; background: #0f172a; }
.generated-media figcaption { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; padding: 0.5rem 0.7rem; color: #64748b; font-size: 0.7rem; }
.generated-media figcaption span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.generated-media figcaption a { flex: 0 0 auto; color: #4f46e5; font-weight: 800; text-decoration: none; }
.generated-media figcaption a:hover { text-decoration: underline; }
.blocked-media { margin: 0.55rem 0; padding: 0.65rem 0.75rem; border: 1px solid #fecaca; border-radius: 0.75rem; color: #b91c1c; background: #fef2f2; white-space: normal; font-size: 0.78rem; }

.tool-call-box { margin-top: 0.55rem; padding: 0.8rem; border: 1px solid #bae6fd; border-radius: 0.85rem; color: #0c4a6e; background: rgba(240, 249, 255, 0.92); }
.tool-call-heading { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.65rem; font-size: 0.78rem; }
.tool-call-heading span { padding: 0.2rem 0.4rem; border-radius: 0.35rem; color: white; background: #0284c7; font-size: 0.75rem; font-weight: 900; letter-spacing: 0.05em; }
.tool-call-item { padding: 0.65rem 0.75rem; border: 1px solid #dbeafe; border-radius: 0.7rem; background: rgba(255, 255, 255, 0.84); }
.tool-call-item + .tool-call-item { margin-top: 0.5rem; }
.tool-call-item code { color: #0369a1; font-size: 0.78rem; font-weight: 800; }
.tool-call-item pre { margin-top: 0.45rem; white-space: pre-wrap; overflow-wrap: anywhere; color: #334155; font-size: 0.75rem; line-height: 1.55; }
.tool-call-box > small { display: block; margin-top: 0.55rem; color: #64748b; line-height: 1.5; }
.tool-call-heading i { margin-left: auto; padding: 0.2rem 0.45rem; border-radius: 999px; font-style: normal; font-size: 0.75rem; font-weight: 800; background: #e0f2fe; color: #0369a1; }
.tool-call-heading i.tool-status-executed { background: #fef3c7; color: #92400e; }
.tool-call-heading i.tool-status-returned { background: #dcfce7; color: #166534; }
.tool-result-preview { margin-top: 0.55rem; padding-top: 0.55rem; border-top: 1px dashed #bae6fd; }
.tool-result-preview span { color: #0f766e; font-size: 0.7rem; font-weight: 800; }
.tool-result-preview pre { margin-top: 0.3rem; }
.tool-result-message { margin-top: 0.55rem; padding: 0.7rem 0.75rem; border: 1px dashed #7dd3fc; border-radius: 0.7rem; background: rgba(236, 254, 255, 0.78); color: #155e75; }
.tool-result-message-heading { display: flex; align-items: center; gap: 0.45rem; font-size: 0.75rem; }
.tool-result-message-heading span { padding: 0.18rem 0.36rem; border-radius: 0.35rem; color: white; background: #0891b2; font-size: 0.75rem; font-weight: 900; letter-spacing: 0.05em; }
.tool-result-message-heading code { margin-left: auto; color: #0e7490; font-size: 0.7rem; }
.tool-result-message > pre { margin-top: 0.45rem; white-space: pre-wrap; overflow-wrap: anywhere; color: #164e63; font-size: 0.75rem; line-height: 1.5; }

.reasoning-box { margin-top: 0.5rem; padding: 0.7rem 0.85rem; border: 1px solid #ddd6fe; border-radius: 0.8rem; color: #6d28d9; background: rgba(245, 243, 255, 0.88); font-size: 0.78rem; }
.reasoning-box summary { cursor: pointer; font-weight: 700; }
.reasoning-box pre { margin-top: 0.6rem; white-space: pre-wrap; color: #5b21b6; font-family: inherit; line-height: 1.6; }

.typing-indicator { display: flex; gap: 0.3rem; padding: 1rem 1.15rem; border-radius: 0.35rem 1rem 1rem 1rem; background: rgba(255, 255, 255, 0.82); width: fit-content; }
.typing-indicator span { width: 0.42rem; height: 0.42rem; border-radius: 50%; background: #6366f1; animation: typing 1.2s infinite ease-in-out; }
.typing-indicator span:nth-child(2) { animation-delay: 0.15s; }
.typing-indicator span:nth-child(3) { animation-delay: 0.3s; }
@keyframes typing { 0%, 70%, 100% { transform: translateY(0); opacity: 0.35; } 35% { transform: translateY(-4px); opacity: 1; } }

.composer-wrap { z-index: 8; width: min(960px, calc(100% - 1.5rem)); margin: 0 auto; padding-bottom: 0.65rem; }
.chat-error { display: flex; justify-content: space-between; gap: 1rem; margin-bottom: 0.55rem; padding: 0.65rem 0.9rem; border: 1px solid #fecaca; border-radius: 0.75rem; color: #b91c1c; background: rgba(254, 242, 242, 0.94); font-size: 0.8rem; }
.chat-error button { border: 0; color: inherit; background: transparent; cursor: pointer; font-size: 1rem; }

.composer { padding: 0.75rem; border: 1px solid rgba(148, 163, 184, 0.3); border-radius: 1.15rem; background: rgba(255, 255, 255, 0.9); backdrop-filter: blur(20px); box-shadow: 0 16px 50px rgba(15, 23, 42, 0.13); }
.composer textarea { width: 100%; min-height: 2.7rem; max-height: 180px; resize: none; border: 0; outline: none; padding: 0.55rem 0.6rem; color: #1e293b; background: transparent; line-height: 1.55; }
.composer textarea::placeholder { color: #94a3b8; }
.test-mode-banner { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; margin: 0 0.15rem 0.6rem; padding: 0.5rem 0.65rem; border: 1px solid #bae6fd; border-radius: 0.7rem; color: #075985; background: #f0f9ff; font-size: 0.75rem; }
.test-mode-banner span { display: flex; align-items: center; gap: 0.45rem; }
.test-mode-banner strong { padding: 0.16rem 0.35rem; border-radius: 0.3rem; color: white; background: #0284c7; font-size: 0.75rem; letter-spacing: 0.05em; }
.test-mode-banner button { border: 0; color: #0369a1; background: transparent; cursor: pointer; font-size: 0.7rem; font-weight: 700; }
.composer-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding-top: 0.55rem; border-top: 1px solid #eef2f7; }
.params-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; padding: 0.45rem 0 0.1rem; }
.params-toggle { padding: 0.28rem 0.6rem; border: 1px solid #e2e8f0; border-radius: 999px; color: #475569; background: #f8fafc; font-size: 0.72rem; font-weight: 700; cursor: pointer; }
.params-toggle:hover:not(:disabled) { border-color: #c7d2fe; color: #4338ca; background: #eef2ff; }
.params-toggle:disabled { cursor: not-allowed; opacity: 0.45; }
.params-panel { margin-top: 0.45rem; padding: 0.65rem; border: 1px solid #e2e8f0; border-radius: 0.8rem; background: #f8fafc; display: flex; flex-direction: column; gap: 0.55rem; }
.param-field { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.72rem; font-weight: 700; color: #64748b; }
.param-field textarea, .param-field input { width: 100%; padding: 0.4rem 0.55rem; border: 1px solid #e2e8f0; border-radius: 0.55rem; background: white; color: #1e293b; font-size: 0.78rem; outline: none; }
.param-field textarea { resize: vertical; }
.param-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.55rem; }
.model-picker { display: flex; align-items: center; gap: 0.5rem; min-width: 0; color: #64748b; font-size: 0.75rem; font-weight: 700; }
.model-picker select { max-width: min(310px, 44vw); border: 1px solid #e2e8f0; border-radius: 0.7rem; outline: none; padding: 0.45rem 0.7rem; color: #334155; background: #f8fafc; font-size: 0.75rem; }

.send-actions { display: flex; align-items: center; gap: 0.65rem; }
.input-hint { color: #94a3b8; font-size: 0.75rem; }
.send-button, .stop-button { display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.58rem 0.9rem; border-radius: 0.75rem; color: white; font-size: 0.8rem; font-weight: 800; }
.send-button { background: linear-gradient(135deg, #2563eb, #4f46e5); box-shadow: 0 8px 18px rgba(79, 70, 229, 0.24); }
.send-button span { font-size: 1rem; }
.send-button:disabled { cursor: not-allowed; opacity: 0.45; box-shadow: none; }
.stop-button { background: #ef4444; }
.stop-square { width: 0.55rem; height: 0.55rem; border-radius: 0.12rem; background: white; }
.footer-hint { margin-top: 0.4rem; text-align: center; color: #94a3b8; font-size: 0.75rem; }
.copy-toast { position: fixed; left: 50%; bottom: 7.5rem; z-index: 30; transform: translateX(-50%); padding: 0.55rem 0.85rem; border-radius: 999px; color: white; background: rgba(15, 23, 42, 0.9); font-size: 0.75rem; box-shadow: 0 10px 24px rgba(15, 23, 42, 0.2); }



/* 多模态附件 */
.hidden-file-input { display: none; }
.composer { position: relative; }
.drop-overlay { position: absolute; inset: 0; z-index: 20; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0.35rem; border: 2px dashed #4f46e5; border-radius: 1.15rem; color: #3730a3; background: rgba(238, 242, 255, 0.96); pointer-events: none; }
.drop-overlay strong { font-size: 0.95rem; }
.drop-overlay span { color: #6366f1; font-size: 0.75rem; }
.composer.is-dragging { border-color: #6366f1; }

.pending-attachments { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 0.55rem; margin-bottom: 0.5rem; }
.pending-attachment { min-width: 0; display: grid; grid-template-columns: 54px minmax(0, 1fr) 28px; align-items: center; gap: 0.55rem; padding: 0.45rem; border: 1px solid #dbeafe; border-radius: 0.8rem; background: #f8fbff; }
.pending-attachment img, .pending-attachment video { width: 54px; height: 46px; border-radius: 0.55rem; object-fit: cover; background: #e2e8f0; }
.pending-file-info { min-width: 0; display: flex; flex-direction: column; gap: 0.18rem; }
.pending-file-info strong { overflow: hidden; color: #334155; font-size: 0.75rem; text-overflow: ellipsis; white-space: nowrap; }
.pending-file-info small { color: #64748b; font-size: 0.75rem; }
.pending-attachment > button { width: 26px; height: 26px; border-radius: 50%; color: #64748b; background: #eef2f7; font-size: 1rem; line-height: 1; }
.pending-attachment > button:hover { color: #b91c1c; background: #fee2e2; }

.attachment-prompts { display: flex; align-items: center; gap: 0.4rem; overflow-x: auto; margin: 0 0.15rem 0.45rem; padding-bottom: 0.15rem; scrollbar-width: thin; }
.attachment-prompts > span { flex: 0 0 auto; color: #64748b; font-size: 0.75rem; font-weight: 800; }
.attachment-prompts button { flex: 0 0 auto; padding: 0.3rem 0.55rem; border: 1px solid #ddd6fe; border-radius: 999px; color: #5b21b6; background: #faf5ff; font-size: 0.75rem; font-weight: 700; }
.attachment-prompts button:hover { border-color: #8b5cf6; background: #f3e8ff; }

.composer-left-actions { min-width: 0; display: flex; align-items: center; gap: 0.7rem; }
.media-actions { display: flex; gap: 0.35rem; }
.media-button { display: inline-flex; align-items: center; gap: 0.28rem; padding: 0.42rem 0.55rem; border: 1px solid #dbeafe; border-radius: 0.65rem; color: #1d4ed8; background: #eff6ff; font-size: 0.75rem; font-weight: 800; }
.media-button .button-icon { width: 15px; height: 15px; }
.media-button:hover:not(:disabled) { border-color: #93c5fd; background: #dbeafe; }
.media-button:disabled { cursor: not-allowed; opacity: 0.4; }

.message-attachments { display: grid; grid-template-columns: repeat(2, minmax(0, 220px)); gap: 0.55rem; margin-bottom: 0.65rem; }
.message-attachments.has-video { display: block; max-width: 560px; }
.message-attachment { min-width: 0; overflow: hidden; margin: 0; border: 1px solid rgba(148, 163, 184, 0.28); border-radius: 0.85rem; background: rgba(248, 250, 252, 0.92); }
.message-attachment img { width: 100%; height: 150px; display: block; object-fit: cover; cursor: zoom-in; }
.message-attachment video { width: 100%; max-height: 340px; display: block; background: #0f172a; }
.message-attachment figcaption { display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; padding: 0.42rem 0.55rem; color: #64748b; font-size: 0.75rem; }
.message-attachment figcaption span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.message-attachment figcaption small { flex: 0 0 auto; }
.expired-preview { min-height: 100px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0.35rem; color: #64748b; background: linear-gradient(135deg, #f8fafc, #eef2ff); }
.expired-preview span { padding: 0.2rem 0.42rem; border-radius: 0.35rem; color: white; background: #64748b; font-size: 0.6rem; font-weight: 900; letter-spacing: 0.05em; }
.expired-preview small { font-size: 0.75rem; }


@media (max-width: 1024px) {
  .suggestion-grid.cols-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@media (max-width: 768px) {
  .chat-topbar { padding: 0.7rem; }
  .brand-copy span, .status-pill, .input-hint { display: none; }
  .back-button span:last-child { display: none; }
  .suggestion-grid.cols-3, .suggestion-grid.cols-4 { grid-template-columns: 1fr; }
  .suggestion-card { min-height: auto; }
  .message-card { max-width: 86%; }
  .composer-toolbar { align-items: flex-end; }
  .model-picker { flex-direction: column; align-items: flex-start; }
  .model-picker select { max-width: 54vw; }
  .footer-hint { display: none; }
  .composer-left-actions { align-items: flex-start; flex-direction: column; gap: 0.45rem; }
  .composer-toolbar { gap: 0.5rem; }
  .media-button span { display: none; }
  .media-button { padding: 0.45rem; }
  .model-picker { flex-direction: row; align-items: center; }
  .model-picker > span { display: none; }
  .model-picker select { max-width: 42vw; }
  .message-attachments { grid-template-columns: 1fr; }
  .message-attachment img { height: 180px; }
  .pending-attachments { grid-template-columns: 1fr; }
  .quick-new-chat span, .history-button span { display: none; }
  .quick-new-chat, .history-button { width: 2.35rem; padding: 0.5rem; }
  .history-drawer { width: min(94vw, 390px); }
  .history-drawer-foot { align-items: flex-start; flex-direction: column; }
  .history-drawer-foot .clear-history-button { padding-left: 0; }
  .video-generation-hint { align-items: flex-start; flex-direction: column; }
}

/* ===== 暗色适配（scoped 内以 [data-theme="dark"] 覆盖硬编码浅色） ===== */
[data-theme="dark"] .chat-page { color: var(--text-strong); }
[data-theme="dark"] .message-card,
[data-theme="dark"] .history-item,
[data-theme="dark"] .suggestion-card,
[data-theme="dark"] .composer,
[data-theme="dark"] .pending-attachment,
[data-theme="dark"] .message-attachment,
[data-theme="dark"] .new-chat-button {
  background-color: var(--surface);
  border-color: var(--border);
  color: var(--text-strong);
}
[data-theme="dark"] .message-meta,
[data-theme="dark"] .message-action,
[data-theme="dark"] .copy-message,
[data-theme="dark"] .history-heading small,
[data-theme="dark"] .history-item-main small,
[data-theme="dark"] .history-empty small,
[data-theme="dark"] .suggestion-card small,
[data-theme="dark"] .suggestion-action,
[data-theme="dark"] .input-hint,
[data-theme="dark"] .footer-hint,
[data-theme="dark"] .generated-media figcaption,
[data-theme="dark"] .model-picker,
[data-theme="dark"] .pending-file-info small,
[data-theme="dark"] .attachment-prompts > span {
  color: var(--text-subtle);
}
[data-theme="dark"] .message-action { background-color: var(--surface-soft); border-color: var(--border); }
[data-theme="dark"] .generated-media { background-color: var(--surface-sunken); border-color: var(--border); }
[data-theme="dark"] .generated-media img { background: linear-gradient(135deg, var(--surface-soft), var(--surface-sunken)); }
[data-theme="dark"] .tool-call-box { background-color: var(--surface-soft); border-color: var(--info-border); color: var(--text-strong); }
[data-theme="dark"] .tool-call-item { background-color: var(--surface); border-color: var(--border); }
[data-theme="dark"] .tool-call-item code,
[data-theme="dark"] .tool-call-item pre,
[data-theme="dark"] .tool-call-box > small,
[data-theme="dark"] .tool-call-heading i { color: var(--text); }
[data-theme="dark"] .tool-call-heading i { background-color: var(--muted-bg); }
[data-theme="dark"] .tool-result-message { background-color: var(--surface-soft); border-color: var(--info-border); color: var(--text); }
[data-theme="dark"] .tool-result-message > pre { color: var(--text); }
[data-theme="dark"] .reasoning-box { background-color: var(--surface-soft); border-color: var(--info-border); color: var(--text); }
[data-theme="dark"] .reasoning-box pre { color: var(--text); }
[data-theme="dark"] .blocked-media { background-color: var(--danger-bg); border-color: var(--danger-border); color: var(--danger-fg); }
[data-theme="dark"] .copy-toast { background-color: var(--surface-solid); border-color: var(--border); color: var(--text-strong); }
[data-theme="dark"] .history-search input { color: var(--text-strong); }
[data-theme="dark"] .history-search input::placeholder { color: var(--text-subtle); }
[data-theme="dark"] .history-empty strong,
[data-theme="dark"] .pending-file-info strong,
[data-theme="dark"] .suggestion-card strong { color: var(--text-strong); }
[data-theme="dark"] .attachment-prompts button,
[data-theme="dark"] .media-button { background-color: var(--info-bg); border-color: var(--info-border); color: var(--info-fg); }
[data-theme="dark"] .test-mode-banner { background-color: var(--surface-soft); border-color: var(--info-border); color: var(--text); }
[data-theme="dark"] .history-empty-icon,
[data-theme="dark"] .welcome-orb { background-color: var(--surface-soft); color: var(--text-muted); }
[data-theme="dark"] .model-picker select { background-color: var(--surface-sunken); border-color: var(--border); color: var(--text); }
[data-theme="dark"] .expired-preview span { background-color: var(--muted-fg); }
[data-theme="dark"] .send-button,
[data-theme="dark"] .stop-button { box-shadow: none; }
</style>

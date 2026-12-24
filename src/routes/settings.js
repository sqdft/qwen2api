const express = require('express')
const crypto = require('crypto')
const router = express.Router()
const config = require('../config')
const DataPersistence = require('../utils/data-persistence')
const { apiKeyVerify, adminKeyVerify } = require('../middlewares/authorization')
const { logger } = require('../utils/logger')

const dataPersistence = new DataPersistence()

// 当前部署是否支持运行时设置持久化（none 模式下只能改内存，重启即丢失）
const canPersist = () => config.dataSaveMode === 'file' || config.dataSaveMode === 'redis'

router.get('/settings', adminKeyVerify, async (req, res) => {
  // 分离管理员密钥和普通密钥
  const regularKeys = config.apiKeys.filter(key => key !== config.adminKey)

  res.json({
    apiKey: config.apiKey, // 保持向后兼容
    adminKey: config.adminKey,
    regularKeys: regularKeys,
    defaultHeaders: config.defaultHeaders,
    defaultCookie: config.defaultCookie,
    autoRefresh: config.autoRefresh,
    autoRefreshInterval: config.autoRefreshInterval,
    batchLoginConcurrency: config.batchLoginConcurrency,
    outThink: config.outThink,
    legacyReasoningInContent: config.legacyReasoningInContent,
    searchInfoMode: config.searchInfoMode,
    chatRetryCount: config.chatRetryCount,
    chatRetryBackoffMs: config.chatRetryBackoffMs,
    minimaxThinking: config.minimaxThinking,
    modelAliases: config.modelAliases || {},
    // UI 用来标注「已持久化 / 仅本次运行生效」
    dataSaveMode: config.dataSaveMode,
    persistenceAvailable: canPersist()
  })
})

// 添加普通API Key
// Persist regular API keys separately so the .env admin key never changes on restart.
const normalizeRegularKeys = (value) => [...new Set((Array.isArray(value) ? value : [])
  .map(key => String(key || '').trim())
  .filter(key => key && key !== config.adminKey))]

/**
 * 在锁内基于最新持久化列表增删普通 Key。
 * 旧实现用本进程 config.apiKeys 整份覆盖，多个 worker 同时操作时会丢 Key。
 */
const mutateRegularKeys = async (mutate) => {
  let outcome = { ok: false, next: [] }
  const persisted = await dataPersistence.mutateSettings((settings) => {
    // 旧版数据把普通 Key 存在 settings.apiKeys 里，尚未写入 regularApiKeys：
    // 此时用内存中的列表兜底，避免面板看得见、删除却报「不存在」
    const current = Array.isArray(settings.regularApiKeys)
      ? normalizeRegularKeys(settings.regularApiKeys)
      : normalizeRegularKeys(config.apiKeys.filter(key => key !== config.adminKey))
    const result = mutate(current) || {}
    const next = normalizeRegularKeys(result.next)
    outcome = { ...result, next }
    settings.regularApiKeys = next
    return settings
  })
  if (!persisted) return { ok: false, next: outcome.next }
  config.apiKeys = [config.adminKey, ...outcome.next].filter(Boolean)
  return outcome
}

const validateRegularKey = (apiKey) => {
  const normalized = String(apiKey || '').trim()
  if (!normalized) return { error: 'API Key 不能为空' }
  if (normalized.length < 12) return { error: 'API Key 长度不能少于 12 位' }
  if (/\s/.test(normalized)) return { error: 'API Key 不能包含空格' }
  return { apiKey: normalized }
}

// Generate a regular key for Codex, Hermes, and other external agents.
router.post('/generateRegularKey', adminKeyVerify, async (req, res) => {
  try {
    const outcome = await mutateRegularKeys((current) => {
      let apiKey
      do {
        apiKey = `sk-qwen-${crypto.randomBytes(24).toString('hex')}`
      } while (config.apiKeys.includes(apiKey) || current.includes(apiKey))
      return { ok: true, next: [...current, apiKey], apiKey }
    })
    if (!outcome.ok) {
      return res.status(500).json({ error: 'API Key 持久化失败，请检查数据存储配置' })
    }

    res.status(201).json({ apiKey: outcome.apiKey, message: 'API Key 生成成功' })
  } catch (error) {
    logger.error('生成 API Key 失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

// Add a custom regular API key.
router.post('/addRegularKey', adminKeyVerify, async (req, res) => {
  try {
    const validation = validateRegularKey(req.body.apiKey)
    if (validation.error) {
      return res.status(400).json({ error: validation.error })
    }

    const outcome = await mutateRegularKeys((current) => {
      if (current.includes(validation.apiKey)) return { ok: false, reason: 'exists', next: current }
      return { ok: true, next: [...current, validation.apiKey] }
    })
    if (!outcome.ok) {
      if (outcome.reason === 'exists') return res.status(409).json({ error: 'API Key 已存在' })
      return res.status(500).json({ error: 'API Key 持久化失败，请检查数据存储配置' })
    }

    res.status(201).json({ apiKey: validation.apiKey, message: 'API Key 添加成功' })
  } catch (error) {
    logger.error('添加 API Key 失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

// Delete a regular API key.
router.post('/deleteRegularKey', adminKeyVerify, async (req, res) => {
  try {
    const apiKey = String(req.body.apiKey || '').trim()
    if (!apiKey) return res.status(400).json({ error: 'API Key 不能为空' })
    if (apiKey === config.adminKey) {
      return res.status(403).json({ error: '不能删除管理员密钥' })
    }

    const outcome = await mutateRegularKeys((current) => {
      if (!current.includes(apiKey)) return { ok: false, reason: 'missing', next: current }
      return { ok: true, next: current.filter(key => key !== apiKey) }
    })
    if (!outcome.ok) {
      if (outcome.reason === 'missing') return res.status(404).json({ error: 'API Key 不存在' })
      return res.status(500).json({ error: 'API Key 删除后持久化失败' })
    }

    res.json({ message: 'API Key 删除成功' })
  } catch (error) {
    logger.error('删除 API Key 失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

router.post('/setAutoRefresh', adminKeyVerify, async (req, res) => {
  try {
    const { autoRefresh, autoRefreshInterval } = req.body

    if (typeof autoRefresh !== 'boolean') {
      return res.status(400).json({ error: '无效的自动刷新设置' })
    }

    if (autoRefreshInterval !== undefined) {
      const interval = parseInt(autoRefreshInterval)
      if (isNaN(interval) || interval < 0) {
        return res.status(400).json({ error: '无效的自动刷新间隔' })
      }
    }
    config.autoRefresh = autoRefresh
    config.autoRefreshInterval = autoRefreshInterval || 6 * 60 * 60
    // 立即重建令牌刷新定时器，否则改了开关旧定时器仍在跑 / 新定时器不会建
    try {
      require('../utils/account').applyAutoRefreshSchedule()
    } catch (error) {
      logger.warn(`重建自动刷新定时器失败: ${error.message}`, 'CONFIG')
    }
    const persisted = await dataPersistence.saveSettings({
      autoRefresh: config.autoRefresh,
      autoRefreshInterval: config.autoRefreshInterval
    })
    logger.info(`自动刷新设置更新: enabled=${config.autoRefresh}, interval=${config.autoRefreshInterval}s (持久化: ${persisted ? '是' : '否'})`, 'CONFIG')
    res.json({
      status: true,
      message: '自动刷新设置更新成功',
      persisted
    })
  } catch (error) {
    logger.error('更新自动刷新设置失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

// 更新批量登录并发数
router.post('/setBatchLoginConcurrency', adminKeyVerify, async (req, res) => {
  try {
    const concurrency = parseInt(req.body.batchLoginConcurrency)

    if (isNaN(concurrency) || concurrency < 1 || concurrency > 20) {
      return res.status(400).json({ error: '无效的批量登录并发数，允许范围为 1-20' })
    }

    config.batchLoginConcurrency = concurrency
    const persisted = await dataPersistence.saveSettings({ batchLoginConcurrency: concurrency })
    logger.info(`批量登录并发数更新: ${concurrency} (持久化: ${persisted ? '是' : '否'})`, 'CONFIG')
    res.json({
      status: true,
      message: '批量登录并发数更新成功',
      persisted
    })
  } catch (error) {
    logger.error('更新批量登录并发数失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

// 更新思考输出设置
router.post('/setOutThink', adminKeyVerify, async (req, res) => {
  try {
    const { outThink } = req.body;
    if (typeof outThink !== 'boolean') {
      return res.status(400).json({ error: '无效的思考输出设置' })
    }

    config.outThink = outThink
    const persisted = await dataPersistence.saveSettings({ outThink })
    logger.info(`思考输出设置更新: ${outThink} (持久化: ${persisted ? '是' : '否'})`, 'CONFIG')
    res.json({
      status: true,
      message: '思考输出设置更新成功',
      persisted
    })
  } catch (error) {
    logger.error('更新思考输出设置失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

// 更新推理输出格式（旧版：推理并入 content 的 <think> 标签；关闭：推理走 reasoning_content）
router.post('/setLegacyReasoning', adminKeyVerify, async (req, res) => {
  try {
    const { legacyReasoningInContent } = req.body
    if (typeof legacyReasoningInContent !== 'boolean') {
      return res.status(400).json({ error: '无效的推理格式设置' })
    }

    config.legacyReasoningInContent = legacyReasoningInContent
    const persisted = await dataPersistence.saveSettings({ legacyReasoningInContent })
    logger.info(`推理格式设置更新: legacy=${legacyReasoningInContent} (持久化: ${persisted ? '是' : '否'})`, 'CONFIG')
    res.json({
      status: true,
      message: '推理格式设置更新成功',
      persisted
    })
  } catch (error) {
    logger.error('更新推理格式设置失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

// 更新搜索信息模式
router.post('/search-info-mode', adminKeyVerify, async (req, res) => {
  try {
    const { searchInfoMode } = req.body
    if (!['table', 'text'].includes(searchInfoMode)) {
      return res.status(400).json({ error: '无效的搜索信息模式' })
    }

    config.searchInfoMode = searchInfoMode
    const persisted = await dataPersistence.saveSettings({ searchInfoMode })
    logger.info(`搜索信息模式更新: ${searchInfoMode} (持久化: ${persisted ? '是' : '否'})`, 'CONFIG')
    res.json({
      status: true,
      message: '搜索信息模式更新成功',
      persisted
    })
  } catch (error) {
    logger.error('更新搜索信息模式失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

// 更新 MiniMax 深度思考三态开关（auto=按模型名 / on=全部强制开 / off=全部强制关）
router.post('/setMinimaxThinking', adminKeyVerify, async (req, res) => {
  try {
    const { minimaxThinking } = req.body
    if (!['auto', 'on', 'off'].includes(minimaxThinking)) {
      return res.status(400).json({ error: '无效的 MiniMax 深度思考设置' })
    }

    config.minimaxThinking = minimaxThinking
    const persisted = await dataPersistence.saveSettings({ minimaxThinking })
    logger.info(`MiniMax 深度思考设置更新: ${minimaxThinking} (持久化: ${persisted ? '是' : '否'})`, 'CONFIG')

    res.json({
      status: true,
      message: 'MiniMax 深度思考设置更新成功',
      persisted
    })
  } catch (error) {
    logger.error('更新 MiniMax 深度思考设置失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

// 更新聊天请求 retry 配置
router.post('/setRetryConfig', adminKeyVerify, async (req, res) => {
  try {
    const { chatRetryCount, chatRetryBackoffMs } = req.body
    const count = parseInt(chatRetryCount, 10)
    const backoff = parseInt(chatRetryBackoffMs, 10)

    if (isNaN(count) || count < 0 || count > 10) {
      return res.status(400).json({ error: '无效的 retry 次数，允许范围为 0-10' })
    }
    if (isNaN(backoff) || backoff < 0 || backoff > 60000) {
      return res.status(400).json({ error: '无效的 backoff 毫秒数，允许范围为 0-60000' })
    }

    config.chatRetryCount = count
    config.chatRetryBackoffMs = backoff

    // 持久化 (在 'none' 模式下 saveSettings вернёт false, но это ОК — env baseline остаётся)
    const persisted = await dataPersistence.saveSettings({
      chatRetryCount: count,
      chatRetryBackoffMs: backoff
    })

    logger.info(
      `聊天 retry 配置更新: count=${count}, backoff=${backoff}ms (持久化: ${persisted ? '是' : '否'})`,
      'CONFIG',
      '⚙️'
    )

    res.json({
      status: true,
      message: '聊天 retry 配置更新成功',
      persisted
    })
  } catch (error) {
    logger.error('更新聊天 retry 配置失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

// 更新模型别名 / 自动降级链
router.post('/setModelAliases', adminKeyVerify, async (req, res) => {
  try {
    const raw = req.body?.modelAliases
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return res.status(400).json({ error: 'modelAliases 必须是对象，如 {"gpt-4o": ["glm-5.2","kimi-k2.5"]}' })
    }
    const { normalizeAliases } = require('../utils/model-fallback')
    const aliases = normalizeAliases(raw)
    config.modelAliases = aliases
    const persisted = await dataPersistence.saveSettings({ modelAliases: aliases })
    logger.info(`模型别名更新: ${Object.keys(aliases).length} 条 (持久化: ${persisted ? '是' : '否'})`, 'CONFIG')
    res.json({ status: true, message: '模型别名更新成功', modelAliases: aliases, persisted })
  } catch (error) {
    logger.error('更新模型别名失败', 'CONFIG', '', error)
    res.status(500).json({ error: error.message })
  }
})

module.exports = router

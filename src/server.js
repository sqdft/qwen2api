const express = require('express')
const bodyParser = require('body-parser')
const config = require('./config/index.js')
const cors = require('cors')
const { logger } = require('./utils/logger')
const { initSsxmodManager } = require('./utils/ssxmod-manager')
const DataPersistence = require('./utils/data-persistence')
const app = express()
const path = require('path')
const fs = require('fs')
const modelsRouter = require('./routes/models.js')
const chatRouter = require('./routes/chat.js')
const responsesRouter = require('./routes/responses.js')
const cliChatRouter = require('./routes/cli.chat.js')
const anthropicRouter = require('./routes/anthropic.js')
const verifyRouter = require('./routes/verify.js')
const accountsRouter = require('./routes/accounts.js')
const zaiAccountsRouter = require('./routes/zai-accounts.js')
const kimiAccountsRouter = require('./routes/kimi-accounts.js')
const minimaxAccountsRouter = require('./routes/minimax-accounts.js')
const mioraAccountsRouter = require('./routes/miora-accounts.js')
const settingsRouter = require('./routes/settings.js')
const logsRouter = require('./routes/logs.js')
const healthRouter = require('./routes/health.js')
const diagnosticsRouter = require('./routes/diagnostics.js')
const usageRouter = require('./routes/usage.js')

if (config.dataSaveMode === 'file') {
  if (!fs.existsSync(path.join(__dirname, '../data/data.json'))) {
    fs.writeFileSync(path.join(__dirname, '../data/data.json'), JSON.stringify({"accounts": [] }, null, 2))
  }
}

// 初始化 SSXMOD Cookie 管理器
initSsxmodManager()

// 进程级兜底：未捕获的异步拒绝只记日志，不允许打崩整个网关服务
process.on('unhandledRejection', (reason) => {
  logger.error('未处理的 Promise 拒绝（已拦截，服务继续运行）', 'PROCESS', '', reason)
})

// 同步异常无法被 try/catch 覆盖，且抛出后进程状态不可信：记录后关闭监听并退出，
// 交由 pm2 / 启动器拉起。不退出会让服务带着不确定状态继续应答，问题更难排查。
let httpServer = null
process.on('uncaughtException', (error) => {
  logger.error('未捕获的同步异常，进程将退出（请用 pm2 守护以便自动拉起）', 'PROCESS', '', error)
  try { if (httpServer) httpServer.close() } catch (_) {}
  setTimeout(() => process.exit(1), 3000).unref()
})

app.use(bodyParser.json({ limit: '128mb' }))
app.use(bodyParser.urlencoded({ limit: '128mb', extended: true }))
app.use(cors())

// 每个请求分配 requestId：回写响应头，并通过 AsyncLocalStorage 带到该请求的异步日志里
app.use((req, res, next) => {
  const incoming = String(req.headers['x-request-id'] || '').trim()
  const requestId = incoming && incoming.length <= 64
    ? incoming
    : `req_${require('crypto').randomUUID().replace(/-/g, '').slice(0, 12)}`
  req.requestId = requestId
  res.setHeader('X-Request-Id', requestId)
  require('./utils/request-context').runWithRequestId(requestId, next)
})

// API路由
app.use(modelsRouter)
app.use(chatRouter)
app.use(responsesRouter)
app.use(cliChatRouter)
app.use(anthropicRouter)
app.use(verifyRouter)
app.use('/api', accountsRouter)
app.use('/api/zai', zaiAccountsRouter)
app.use('/api', kimiAccountsRouter)
app.use('/api', minimaxAccountsRouter)
app.use('/api', mioraAccountsRouter)
app.use('/api', settingsRouter)
app.use('/api', logsRouter)
app.use('/api', diagnosticsRouter)
app.use('/api', usageRouter)
// 探活端点放在静态资源之前，避免被 SPA 回退吞掉
app.use(healthRouter)

const dashboardDistPath = path.join(__dirname, '../public/dist')
const dashboardIndexPath = path.join(dashboardDistPath, 'index.html')

// Hashed assets may be cached forever, but index.html must always be revalidated.
// This prevents a rebuilt dashboard from going blank because the browser kept an old asset hash.
app.use(express.static(dashboardDistPath, {
  setHeaders: (res, filePath) => {
    if (path.basename(filePath) === 'index.html') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    }
  }
}))

app.get('*', (req, res) => {
  // Do not return index.html for a missing JS/CSS/image asset. Returning HTML to a
  // module request causes a MIME error and leaves the entire Vue page blank.
  if (path.extname(req.path)) {
    return res.status(404).send('静态资源不存在')
  }

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
  res.sendFile(dashboardIndexPath, (err) => {
    if (err) {
      logger.error('管理页面加载失败', 'SERVER', '', err)
      res.status(500).send('服务器内部错误')
    }
  })
})

// 处理错误中间件（必须放在所有路由之后）
app.use((err, req, res, next) => {
  logger.error('服务器内部错误', 'SERVER', '', err)
  res.status(500).send('服务器内部错误')
})


// 服务器启动信息
const serverInfo = {
  // 如实反映实际绑定：listenAddress 为空时 app.listen(port) 会绑 0.0.0.0，
  // 旧写法回落到 'localhost' 会让人误以为只有本机可访问
  address: config.listenAddress || '0.0.0.0（全部网卡）',
  port: config.listenPort,
  outThink: config.outThink ? '开启' : '关闭',
  legacyReasoning: config.legacyReasoningInContent ? '开启' : '关闭',
  searchInfoMode: config.searchInfoMode === 'table' ? '表格' : '文本',
  dataSaveMode: config.dataSaveMode,
  logLevel: config.logLevel,
  enableFileLog: config.enableFileLog
}

// 应用持久化的运行时设置（web UI > env > hardcoded default）
// Web UI 可覆盖 chatRetryCount / chatRetryBackoffMs; env в config/index.js — baseline
const applyPersistedSettings = async () => {
  try {
    const persisted = await new DataPersistence().loadSettings()
    if (persisted.chatRetryCount !== undefined && persisted.chatRetryCount !== '') {
      const v = parseInt(persisted.chatRetryCount, 10)
      if (!isNaN(v) && v >= 0) config.chatRetryCount = v
    }
    if (persisted.chatRetryBackoffMs !== undefined && persisted.chatRetryBackoffMs !== '') {
      const v = parseInt(persisted.chatRetryBackoffMs, 10)
      if (!isNaN(v) && v >= 0) config.chatRetryBackoffMs = v
    }
    if (persisted.minimaxThinking !== undefined && ['auto', 'on', 'off'].includes(persisted.minimaxThinking)) {
      config.minimaxThinking = persisted.minimaxThinking
    }
    if (persisted.modelAliases && typeof persisted.modelAliases === 'object' && !Array.isArray(persisted.modelAliases)) {
      try {
        config.modelAliases = require('./utils/model-fallback').normalizeAliases(persisted.modelAliases)
      } catch (_) {}
    }
    if (typeof persisted.autoRefresh === 'boolean') {
      config.autoRefresh = persisted.autoRefresh
    }
    if (persisted.autoRefreshInterval !== undefined && persisted.autoRefreshInterval !== '') {
      const v = parseInt(persisted.autoRefreshInterval, 10)
      if (!isNaN(v) && v >= 1) config.autoRefreshInterval = v
    }
    if (persisted.batchLoginConcurrency !== undefined && persisted.batchLoginConcurrency !== '') {
      const v = parseInt(persisted.batchLoginConcurrency, 10)
      if (!isNaN(v) && v >= 1 && v <= 20) config.batchLoginConcurrency = v
    }
    if (typeof persisted.outThink === 'boolean') {
      config.outThink = persisted.outThink
    }
    if (typeof persisted.legacyReasoningInContent === 'boolean') {
      config.legacyReasoningInContent = persisted.legacyReasoningInContent
    }
    if (persisted.searchInfoMode !== undefined && ['table', 'text'].includes(persisted.searchInfoMode)) {
      config.searchInfoMode = persisted.searchInfoMode
    }
    // 账户管理器在 require 阶段已用 env/默认值建过刷新定时器，
    // 持久化设置覆盖 config 后需要重建，才能让 autoRefresh 真正生效
    try {
      require('./utils/account').applyAutoRefreshSchedule()
    } catch (_) {}
    // The admin key always comes from .env; only regular keys are persisted.
    if (Array.isArray(persisted.regularApiKeys)) {
      const regularKeys = [...new Set(persisted.regularApiKeys
        .map(key => String(key || '').trim())
        .filter(key => key && key !== config.adminKey))]
      config.apiKeys = [config.adminKey, ...regularKeys].filter(Boolean)
    } else if (Array.isArray(persisted.apiKeys) && persisted.apiKeys.length > 0) {
      // Backward compatibility with the old persisted apiKeys array.
      const legacyAdminKey = persisted.apiKeys[0]
      const regularKeys = [...new Set(persisted.apiKeys
        .filter(key => key !== legacyAdminKey && key !== config.adminKey)
        .map(key => String(key || '').trim())
        .filter(Boolean))]
      config.apiKeys = [config.adminKey, ...regularKeys].filter(Boolean)
    }
  } catch (err) {
    logger.warn('加载持久化设置失败, 使用 env/默认值', 'CONFIG', '', err.message)
  }
}

const startServer = () => {
  // MiniMax 每日自动签到（每 30 分钟对齐检查，启动 15 秒后先跑一轮）
  require('./providers/minimax/checkin.js').startCheckinScheduler()
  if (config.listenAddress) {
    httpServer = app.listen(config.listenPort, config.listenAddress, () => {
      logger.server('服务器启动成功', 'SERVER', serverInfo)
      logger.info('开源地址: https://github.com/Rfym21/Qwen2API', 'INFO')
      logger.info('电报群聊: https://t.me/nodejs_project', 'INFO')
    })
  } else {
    httpServer = app.listen(config.listenPort, () => {
      logger.server('服务器启动成功', 'SERVER', serverInfo)
      logger.info('开源地址: https://github.com/Rfym21/Qwen2API', 'INFO')
      logger.info('电报群聊: https://t.me/nodejs_project', 'INFO')
    })
  }
}

applyPersistedSettings().finally(startServer)

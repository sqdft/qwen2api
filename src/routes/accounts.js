const express = require('express')
const router = express.Router()
const config = require('../config')
const accountManager = require('../utils/account')
const { logger } = require('../utils/logger')
const { JwtDecode } = require('../utils/tools')
const { adminKeyVerify } = require('../middlewares/authorization')
const { deleteAccount, saveAccounts, refreshAccountToken } = require('../utils/setting')
const { parseAccountLine } = require('../utils/account-parser')
const { isValidProxyUrl } = require('../utils/proxy-helper')
const { DEFAULT_CLI_QUOTA_LIMIT, getAccountCliState } = require('../utils/cli-support')
const kimiPool = require('../providers/kimi/pool.js')
const minimaxPool = require('../providers/minimax/pool.js')
const { startQwenBinding, confirmQwenLogin, cancelQwenBinding, completeQwenBinding, getQwenBindingStatus } = require('../providers/qwen/auth.js')

// 仅在 proxy 字段存在时触发；空字符串/null 一律视为"清除代理"，无需校验
const PROXY_FORMAT_ERROR = '代理 URL 格式无效，应以 http://、https:// 或 socks5:// 开头'

const batchAccountTasks = new Map()
const BATCH_TASK_RETENTION_MS = 1000 * 60 * 30
const BATCH_TASK_RESULT_LIMIT = 12

/**
 * 生成批量任务 ID
 * @returns {string} 任务 ID
 */
const generateBatchTaskId = () => `batch_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`

/**
 * 计划清理已完成的批量任务
 * @param {string} taskId - 任务 ID
 */
const scheduleBatchTaskCleanup = (taskId) => {
  setTimeout(() => {
    batchAccountTasks.delete(taskId)
  }, BATCH_TASK_RETENTION_MS)
}

/**
 * 解析批量账号文本
 * 行格式（与 ENV ACCOUNTS 一致）：
 *   email:password                  — 老格式
 *   email:password|proxy_url        — 新格式，附带账号级代理
 * @param {string} accountsText - 原始账号文本
 * @returns {{ accountLines: string[], parsedAccounts: Array<{ email: string, password: string, proxy: string|null }>, invalidCount: number }} 解析结果
 */
const parseBatchAccountsText = (accountsText) => {
  const normalizedText = String(accountsText).replace(/[\r]/g, '\n')
  const accountLines = normalizedText
    .split('\n')
    .map(item => item.trim())
    .filter(item => item !== '')

  const parsedAccounts = []
  let invalidCount = 0

  for (const accountLine of accountLines) {
    const parsed = parseAccountLine(accountLine)
    if (!parsed) {
      invalidCount++
      continue
    }
    // 行格式合法但 proxy 字段格式错误，整行视为无效，避免后续登录后才暴露失败
    if (parsed.proxy && !isValidProxyUrl(parsed.proxy)) {
      invalidCount++
      continue
    }
    parsedAccounts.push(parsed)
  }

  return {
    accountLines,
    parsedAccounts,
    invalidCount
  }
}

/**
 * 构造新的批量任务
 * @param {number} total - 总条目数
 * @param {number} valid - 有效条目数
 * @param {number} skipped - 跳过条目数
 * @param {number} invalid - 无效条目数
 * @returns {object} 任务对象
 */
const createBatchAccountTask = (total, valid, skipped, invalid) => {
  const concurrency = Math.max(1, parseInt(config.batchLoginConcurrency) || 5)
  const task = {
    id: generateBatchTaskId(),
    status: 'pending',
    message: '任务已创建，等待执行',
    concurrency,
    total,
    valid,
    skipped,
    invalid,
    processed: 0,
    completed: skipped + invalid,
    success: 0,
    failed: 0,
    activeEmails: [],
    failedEmails: [],
    recentResults: [],
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null
  }

  batchAccountTasks.set(task.id, task)
  return task
}

/**
 * 记录批量任务最近结果
 * @param {object} task - 任务对象
 * @param {object} result - 单条结果
 */
const pushBatchTaskResult = (task, result) => {
  task.recentResults.unshift(result)
  if (task.recentResults.length > BATCH_TASK_RESULT_LIMIT) {
    task.recentResults.length = BATCH_TASK_RESULT_LIMIT
  }
}

/**
 * 获取批量任务快照
 * @param {object} task - 任务对象
 * @returns {object} 可序列化的任务状态
 */
const getBatchTaskSnapshot = (task) => {
  const total = task.total || 0
  const progress = total > 0 ? Number(((task.completed / total) * 100).toFixed(2)) : 100

  return {
    taskId: task.id,
    status: task.status,
    message: task.message,
    total: task.total,
    valid: task.valid,
    skipped: task.skipped,
    invalid: task.invalid,
    processed: task.processed,
    completed: task.completed,
    pending: Math.max(0, task.total - task.completed),
    success: task.success,
    failed: task.failed,
    progress,
    concurrency: task.concurrency,
    activeEmails: task.activeEmails,
    failedEmails: task.failedEmails,
    recentResults: task.recentResults,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt
  }
}

/**
 * 更新批量任务文案
 * @param {object} task - 任务对象
 */
const updateBatchTaskMessage = (task) => {
  if (task.status === 'completed') {
    task.message = `批量添加完成，成功 ${task.success} 个，失败 ${task.failed} 个`
    return
  }

  if (task.status === 'failed') {
    if (!task.message) {
      task.message = '批量添加执行失败'
    }
    return
  }

  const activeCount = task.activeEmails.length
  if (activeCount > 0) {
    task.message = `正在处理 ${task.completed}/${task.total}，并发中 ${activeCount} 个`
  } else {
    task.message = `正在处理 ${task.completed}/${task.total}`
  }
}

/**
 * 执行单个账号的批量登录任务
 * @param {object} task - 任务对象
 * @param {{ email: string, password: string, proxy: string|null }} account - 账号信息
 */
const processBatchAccountItem = async (task, account) => {
  const { email, password, proxy } = account
  task.activeEmails.push(email)
  updateBatchTaskMessage(task)

  try {
    const authToken = await accountManager.login(email, password, proxy)
    if (!authToken) {
      throw new Error('登录失败')
    }

    const decoded = JwtDecode(authToken)
    const saved = await accountManager.addAccountWithToken(email, password, authToken, decoded.exp, proxy)
    if (!saved) {
      throw new Error('保存失败')
    }

    task.success++
    pushBatchTaskResult(task, {
      email,
      status: 'success',
      message: '登录成功'
    })
  } catch (error) {
    task.failed++
    if (!task.failedEmails.includes(email)) {
      task.failedEmails.push(email)
    }

    pushBatchTaskResult(task, {
      email,
      status: 'failed',
      message: error.message || '登录失败'
    })

    logger.error(`批量登录账号失败: ${email}`, 'ACCOUNT', '', error)
  } finally {
    task.processed++
    task.completed++
    task.activeEmails = task.activeEmails.filter(item => item !== email)
    updateBatchTaskMessage(task)
  }
}

/**
 * 执行批量账号添加任务
 * @param {object} task - 任务对象
 * @param {Array<{ email: string, password: string }>} newAccounts - 待处理账号
 * @returns {Promise<object>} 最终任务对象
 */
const runBatchAccountTask = async (task, newAccounts) => {
  try {
    task.status = 'running'
    task.startedAt = Date.now()
    updateBatchTaskMessage(task)

    if (newAccounts.length === 0) {
      task.status = 'completed'
      task.finishedAt = Date.now()
      updateBatchTaskMessage(task)
      scheduleBatchTaskCleanup(task.id)
      return task
    }

    for (let i = 0; i < newAccounts.length; i += task.concurrency) {
      const batch = newAccounts.slice(i, i + task.concurrency)
      await Promise.allSettled(batch.map(account => processBatchAccountItem(task, account)))
    }

    task.status = 'completed'
    task.finishedAt = Date.now()
    updateBatchTaskMessage(task)
    scheduleBatchTaskCleanup(task.id)
    return task
  } catch (error) {
    task.status = 'failed'
    task.finishedAt = Date.now()
    task.message = error.message || '批量添加执行失败'
    logger.error('批量创建账号失败', 'ACCOUNT', '', error)
    scheduleBatchTaskCleanup(task.id)
    return task
  }
}

// 账号令牌（JWT）掩码占位符
const ACCOUNT_TOKEN_MASK = '••••••••'

/**
 * 掩码账号令牌，避免 getAllAccounts 明文返回 JWT。
 * JWT 相当于登录该 Qwen 账号的凭证，一旦管理密钥泄露即可被批量窃取。
 * 令牌不会被前端回传（新增账号用 email+password 重新登录，编辑代理/刷新仅用 email），
 * 故掩码不会破坏任何回写流程；账号仍可通过 email 区分，刷新是否成功可由 expires 变化判断。
 * @param {string|null|undefined} token 原始 JWT
 * @returns {string} 存在令牌时返回掩码占位符，否则返回空串
 */
const maskAccountToken = (token) => (token ? ACCOUNT_TOKEN_MASK : '')

/**
 * 获取所有账号（分页）
 *
 * @param {number} page 页码
 * @param {number} pageSize 每页数量
 * @returns {Object} 账号列表
 */
router.get('/getAllAccounts', adminKeyVerify, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1
    const pageSize = parseInt(req.query.pageSize) || 1000
    const start = (page - 1) * pageSize

    // 获取所有账号键
    const allAccounts = accountManager.getAllAccountKeys()
    const total = allAccounts.length

    // 分页处理
    const paginatedAccounts = allAccounts.slice(start, start + pageSize)

    // 获取每个账号的详细信息
    const accounts = paginatedAccounts.map(account => {
      return {
        email: account.email,
        password: account.password,
        token: maskAccountToken(account.token),
        expires: account.expires,
        proxy: account.proxy ?? null,
        enabled: account.enabled !== false
      }
    })

    res.json({
      total,
      page,
      pageSize,
      data: accounts
    })
  } catch (error) {
    logger.error('获取账号列表失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /setAccount
 * 添加账号
 *
 * @param {string} email 邮箱
 * @param {string} password 密码
 * @param {string} [proxy] 账号专属代理 URL（可选，HTTP/HTTPS/SOCKS5）
 * @returns {Object} 账号信息
 */
router.post('/setAccount', adminKeyVerify, async (req, res) => {
  try {
    const { email, password, proxy } = req.body

    if (!email || !password) {
      return res.status(400).json({ error: '邮箱和密码不能为空' })
    }

    // 规范化 proxy：空字符串/纯空白/非字符串 → null
    const normalizedProxy = (typeof proxy === 'string' && proxy.trim()) ? proxy.trim() : null

    // 防御性校验：拦截明显的拼写错误（缺协议等），运行时才暴露的错误对用户不友好
    if (normalizedProxy && !isValidProxyUrl(normalizedProxy)) {
      return res.status(400).json({ error: PROXY_FORMAT_ERROR })
    }

    // 检查账号是否已存在
    const exists = accountManager.accountTokens.find(item => item.email === email)
    if (exists) {
      return res.status(409).json({ error: '账号已存在' })
    }

    const authToken = await accountManager.login(email, password, normalizedProxy)
    if (!authToken) {
      return res.status(401).json({ error: '登录失败' })
    }
    // 解析JWT
    const decoded = JwtDecode(authToken)
    const expires = decoded.exp

    const success = await saveAccounts(email, password, authToken, expires, normalizedProxy)

    if (success) {
      res.status(200).json({
        email,
        message: '账号创建成功'
      })
    } else {
      res.status(500).json({ error: '账号创建失败' })
    }
  } catch (error) {
    logger.error('创建账号失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * DELETE /deleteAccount
 * 删除账号
 * 
 * @param {string} email 邮箱
 * @returns {Object} 账号信息
 */
router.delete('/deleteAccount', adminKeyVerify, async (req, res) => {
  try {
    const { email } = req.body

    // 检查账号是否存在
    const exists = await accountManager.accountTokens.find(item => item.email === email)
    if (!exists) {
      return res.status(404).json({ error: '账号不存在' })
    }

    // 删除账号
    const success = await deleteAccount(email)

    if (success) {
      res.json({ message: '账号删除成功' })
    } else {
      res.status(500).json({ error: '账号删除失败' })
    }
  } catch (error) {
    logger.error('删除账号失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})


/**
 * POST /setAccounts
 * 批量添加账号（并行处理）
 *
 * @param {string} accounts 账号列表
 * @returns {Object} 添加结果统计
 */
router.post('/setAccounts', adminKeyVerify, async (req, res) => {
  try {
    let { accounts, async: asyncTask } = req.body
    if (!accounts) {
      return res.status(400).json({ error: '账号列表不能为空' })
    }

    const { accountLines, parsedAccounts, invalidCount } = parseBatchAccountsText(accounts)

    if (accountLines.length === 0) {
      return res.status(400).json({ error: '没有有效的账号' })
    }

    if (parsedAccounts.length === 0) {
      return res.status(400).json({ error: '没有符合格式的账号，请使用 email:password' })
    }

    const existingEmails = new Set(accountManager.getAllAccountKeys().map(acc => acc.email))
    const seenEmails = new Set()
    const newAccounts = []
    let skippedCount = 0

    for (const account of parsedAccounts) {
      if (existingEmails.has(account.email) || seenEmails.has(account.email)) {
        skippedCount++
        continue
      }

      seenEmails.add(account.email)
      newAccounts.push(account)
    }

    const task = createBatchAccountTask(accountLines.length, parsedAccounts.length, skippedCount, invalidCount)

    if (asyncTask === true || asyncTask === 'true') {
      runBatchAccountTask(task, newAccounts)

      return res.status(202).json({
        message: '批量添加任务已创建',
        ...getBatchTaskSnapshot(task)
      })
    }

    await runBatchAccountTask(task, newAccounts)

    res.json({
      message: '批量添加完成',
      ...getBatchTaskSnapshot(task)
    })
  } catch (error) {
    logger.error('批量创建账号失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * GET /batchTasks/:taskId
 * 获取批量添加任务进度
 *
 * @param {string} taskId 任务 ID
 * @returns {Object} 任务进度
 */
router.get('/batchTasks/:taskId', adminKeyVerify, async (req, res) => {
  const { taskId } = req.params
  const task = batchAccountTasks.get(taskId)

  if (!task) {
    return res.status(404).json({ error: '任务不存在或已过期' })
  }

  res.json(getBatchTaskSnapshot(task))
})

/**
 * POST /updateAccountProxy
 * 更新账号专属代理 URL
 * 传入空字符串/null 视为清除代理，回退到全局 PROXY_URL（若存在）
 *
 * @param {string} email 邮箱
 * @param {string|null} proxy 新代理 URL，空表示清除
 * @returns {Object} 更新结果
 */
router.post('/updateAccountProxy', adminKeyVerify, async (req, res) => {
  try {
    const { email, proxy } = req.body

    if (!email) {
      return res.status(400).json({ error: '邮箱不能为空' })
    }

    // 同 /setAccount：仅在传入了非空 proxy 时才校验格式；空值用于清除
    const normalizedProxy = (typeof proxy === 'string' && proxy.trim()) ? proxy.trim() : null
    if (normalizedProxy && !isValidProxyUrl(normalizedProxy)) {
      return res.status(400).json({ error: PROXY_FORMAT_ERROR })
    }

    const exists = accountManager.accountTokens.find(item => item.email === email)
    if (!exists) {
      return res.status(404).json({ error: '账号不存在' })
    }

    const success = await accountManager.updateAccountProxy(email, normalizedProxy)

    if (success) {
      res.json({
        message: '账号代理更新成功',
        email,
        proxy: exists.proxy ?? null
      })
    } else {
      res.status(500).json({ error: '账号代理更新失败' })
    }
  } catch (error) {
    logger.error('更新账号代理失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /refreshAccount
 * 刷新单个账号的令牌
 *
 * @param {string} email 邮箱
 * @returns {Object} 刷新结果
 */
router.post('/refreshAccount', adminKeyVerify, async (req, res) => {
  try {
    const { email } = req.body

    if (!email) {
      return res.status(400).json({ error: '邮箱不能为空' })
    }

    // 检查账号是否存在
    const exists = accountManager.accountTokens.find(item => item.email === email)
    if (!exists) {
      return res.status(404).json({ error: '账号不存在' })
    }

    // 刷新账号令牌
    const success = await accountManager.refreshAccountToken(email)

    if (success) {
      res.json({
        message: '账号令牌刷新成功',
        email: email
      })
    } else {
      res.status(500).json({ error: '账号令牌刷新失败' })
    }
  } catch (error) {
    logger.error('刷新账号令牌失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /refreshAllAccounts
 * 刷新所有账号的令牌
 *
 * @param {number} thresholdHours 过期阈值（小时），默认24小时
 * @returns {Object} 刷新结果
 */
router.post('/refreshAllAccounts', adminKeyVerify, async (req, res) => {
  try {
    const { thresholdHours = 24 } = req.body

    // 执行批量刷新
    const refreshedCount = await accountManager.autoRefreshTokens(thresholdHours)

    res.json({
      message: '批量刷新完成',
      refreshedCount: refreshedCount,
      thresholdHours: thresholdHours
    })
  } catch (error) {
    logger.error('批量刷新账号令牌失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /forceRefreshAllAccounts
 * 强制刷新所有账号的令牌（不管是否即将过期）
 *
 * @returns {Object} 刷新结果
 */
router.post('/forceRefreshAllAccounts', adminKeyVerify, async (req, res) => {
  try {
    // 强制刷新所有账号（设置阈值为很大的值，确保所有账号都会被刷新）
    const refreshedCount = await accountManager.autoRefreshTokens(8760) // 365天

    res.json({
      message: '强制刷新完成',
      refreshedCount: refreshedCount,
      totalAccounts: accountManager.getAllAccountKeys().length
    })
  } catch (error) {
    logger.error('强制刷新账号令牌失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})


/**
 * GET /accountStats
 * 返回 dashboard 用 daily stats + per-account status
 * Status priority: cooldown > warn > token_expiring > active
 *
 * @returns {{
 *   accounts: Array<{
 *     email: string,
 *     stats: { chat: {input,output}, cli: {calls,input,output} },
 *     cliRequestNumber: number,
 *     status: { kind: string, cooldownEndsAt: number|null, lastErrorAt: number|null, lastErrorCode: string|number|null }
 *   }>,
 *   cliQuotaLimit: number
 * }}
 */
router.get('/accountStats', adminKeyVerify, async (req, res) => {
  try {
    const now = Date.now()

    const rotatorStats = accountManager.accountRotator.getStats()
    const usageStats = rotatorStats.usageStats || {}

    const accounts = accountManager.getAllAccountKeys().map(account => {
      const email = account.email
      const rotatorRecord = usageStats[email] || {}
      const cliState = getAccountCliState(account, rotatorRecord, now)

      return {
        email,
        ...cliState
      }
    })

    const cliQuotaLimit = accounts.some(account => account.cliQuotaLimit === DEFAULT_CLI_QUOTA_LIMIT)
      ? DEFAULT_CLI_QUOTA_LIMIT
      : 0

    res.json({
      accounts,
      cliQuotaLimit
    })
  } catch (error) {
    logger.error('获取账户 stats 失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * GET /statsHistory
 * 返回 dashboard /statistics 用 — 历史每日 token 消耗 (90 天 retention).
 * 今日数据合并自 account.stats (live counter) 到 history[today]，
 * 避免新部署后首日 UI 全空。
 *
 * Known edge-case: a ~5 s window at 00:00 between resetting stats=0 and
 * writing statsHistory[yesterday] via saveAllAccounts — a brief "sag"
 * once per day. Not patched (seconds, once per day).
 *
 * @returns {{
 *   today: string,                            // YYYY-MM-DD in server TZ
 *   accounts: Array<{
 *     email: string,
 *     history: Record<string, { chat: {input,output}, cli: {calls,input,output} }>
 *   }>
 * }}
 */
router.get('/statsHistory', adminKeyVerify, async (req, res) => {
  try {
    // today is the same helper used by the archival routine (paired with
    // _getYesterdayKey). The frontend MUST build ranges (currentMonth /
    // prevMonth / last90) off this value, not new Date() — otherwise
    // differing browser/container TZs can shift month boundaries.
    const today = accountManager.getTodayKey()

    const accounts = accountManager.getAllAccountKeys().map(account => {
      // Deep copy of history: the 5 s window at 00:00 has _resetDailyCounters
      // mutating nested chat/cli entries; a shallow top-level copy does not
      // protect against that. The deep copy avoids handing the client a
      // half-reset snapshot.
      const history = {}
      const src = account.statsHistory || {}
      for (const key of Object.keys(src)) {
        const entry = src[key] || {}
        const chat = entry.chat || {}
        const cli = entry.cli || {}
        history[key] = {
          chat: { input: Number(chat.input) || 0, output: Number(chat.output) || 0 },
          cli: {
            calls: Number(cli.calls) || 0,
            input: Number(cli.input) || 0,
            output: Number(cli.output) || 0
          }
        }
      }

      // Today is the live counter from account.stats.
      // Deep copy of chat/cli — otherwise a concurrent accumulateStats call
      // may mutate the object already handed out.
      const s = account.stats || { chat: { input: 0, output: 0 }, cli: { calls: 0, input: 0, output: 0 } }
      history[today] = {
        chat: { input: Number(s.chat?.input) || 0, output: Number(s.chat?.output) || 0 },
        cli: {
          calls: Number(s.cli?.calls) || 0,
          input: Number(s.cli?.input) || 0,
          output: Number(s.cli?.output) || 0
        }
      }

      return { email: account.email, history }
    })

    // Kimi / MiniMax / z.ai / miora 作为伪账号并入（kimi:/minimax:/zai:/miora: 前缀）
    try {
      await kimiPool.ready()
      accounts.push(...kimiPool.getDailyHistoryAccounts())
    } catch (error) {
      logger.error('合并 Kimi 用量历史失败', 'ACCOUNT', '', error)
    }
    try {
      await minimaxPool.ready()
      accounts.push(...minimaxPool.getDailyHistoryAccounts())
    } catch (error) {
      logger.error('合并 MiniMax 用量历史失败', 'ACCOUNT', '', error)
    }
    try {
      const zaiPool = require('../providers/zai/pool.js')
      await zaiPool.ready()
      accounts.push(...zaiPool.getDailyHistoryAccounts())
    } catch (error) {
      logger.error('合并 z.ai 用量历史失败', 'ACCOUNT', '', error)
    }
    try {
      const mioraStats = require('../providers/miora/stats.js')
      accounts.push(...mioraStats.getDailyHistoryAccounts())
    } catch (error) {
      logger.error('合并 miora 用量历史失败', 'ACCOUNT', '', error)
    }

    res.json({ today, accounts })
  } catch (error) {
    logger.error('获取 statsHistory 失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /debug/archiveYesterday
 * Debug-only: manual trigger for the archival/reset routine (used while
 * smoke-testing the storage layer).
 *
 * Registered ONLY when ENABLE_STATS_DEBUG_ARCHIVE === 'true'.
 * NODE_ENV is intentionally NOT used — this repo does not set it
 * (src/start.js, ecosystem.config.js), so 'production' cannot be guaranteed.
 *
 * In any normal (including production) configuration the route is absent —
 * POST returns 404. Caveat: GET on any unknown path falls into app.get('*')
 * and returns the SPA with status 200, so always verify route absence with
 * `-X POST`.
 */
if (process.env.ENABLE_STATS_DEBUG_ARCHIVE === 'true') {
  router.post('/debug/archiveYesterday', adminKeyVerify, async (req, res) => {
    try {
      await accountManager.archiveYesterdayForTest()
      res.json({ ok: true, archivedAt: new Date().toISOString() })
    } catch (error) {
      // The readiness guard inside archiveYesterdayForTest throws with this message.
      if (error && error.message && error.message.includes('not initialized')) {
        return res.status(503).json({ error: 'account manager not initialized, try again' })
      }
      logger.error('debug/archiveYesterday 失败', 'ACCOUNT', '', error)
      res.status(500).json({ error: error.message })
    }
  })
  logger.info('已启用 debug/archiveYesterday 端点 (ENABLE_STATS_DEBUG_ARCHIVE=true)', 'ACCOUNT')
}

/**
 * qwen 账号「重新绑定」：为已入池的账号打开独立登录窗口，
 * 用户人工登录并完成安全验证后确认，提取新令牌**原地替换**该账号凭据。
 * 与 z.ai / Kimi 面板的绑定交互一致，但作用于指定账号（不新增账号）。
 */

/**
 * POST /qwen/startBinding
 * @param {string} req.body.email 目标账号（必须已入池）
 */
router.post('/qwen/startBinding', adminKeyVerify, async (req, res) => {
  try {
    const { email } = req.body || {}
    if (!email) return res.status(400).json({ error: '缺少目标账号 email' })
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      return res.status(400).json({ error: `email 格式不正确: ${email}` })
    }
    // 不在池里也允许开窗：确认绑定时会自动新建账号（首次绑定场景）。
    // 在池里则走原地替换（凭据失效场景）。
    const exists = accountManager.accountTokens.find(item => item.email === email)
    const result = startQwenBinding(email)
    res.status(result.ok ? 200 : 409).json({ ...result, isNewAccount: !exists })
  } catch (error) {
    logger.error('qwen startBinding 失败', 'QWEN', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /qwen/confirmBinding
 * 从绑定窗口提取凭据 → 按 email 原地替换令牌
 */
router.post('/qwen/confirmBinding', adminKeyVerify, async (req, res) => {
  try {
    const result = await confirmQwenLogin()
    if (!result.ok) return res.status(400).json(result)

    // 首次绑定（账号不在池里）→ 新建；已在池里 → 原地替换
    const targetEmail = result.email || ''
    const exists = accountManager.accountTokens.find(item => item.email === targetEmail)
    const password = (req.body && req.body.password) || exists?.password || ''

    // 账号令牌必须用「长效令牌」：页面抓到的是 15 分钟的 access_token，若把它存成 account.token，
    // 15 分钟后会被 _validateAndCleanTokens 判为无效并删号（实测踩过）。
    // 因此优先用密码登录换 30 天令牌，页面 token 只放 qwenAccessToken 供 keeper 使用。
    let accountToken = result.token
    let accountExpires = result.expires
    if (password) {
      try {
        const longToken = await accountManager.tokenManager.login(targetEmail, password, exists || {})
        if (longToken) {
          const decoded = JwtDecode(longToken)
          if (decoded && decoded.exp) {
            accountToken = longToken
            accountExpires = decoded.exp
          }
        }
      } catch (error) {
        logger.warn(`qwen 绑定：密码登录换长效令牌失败（${targetEmail}），先用页面令牌兜底: ${error.message}`, 'QWEN')
      }
    }

    if (!exists) {
      const added = await accountManager.addAccountWithToken(targetEmail, password, accountToken, accountExpires, 'direct')
      if (!added) return res.status(500).json({ ok: false, error: '凭据提取成功，但新建账号失败' })
      logger.info(`qwen 首次绑定：账号 ${targetEmail} 已入池`, 'QWEN')
    }

    const saved = await accountManager.updateAccountToken(targetEmail, accountToken, accountExpires, {
      // 绑定窗口顺带抓到的真实 cookie 罐（阿里云 WAF 反爬链）与当前 access_token。
      // 上游已改为 Authorization: Bearer + 真实 cookie 链，仅自造 ssxmod 不再够用。
      qwenCookies: result.cookies,
      qwenAccessToken: result.token,
      qwenAccessTokenExpires: result.expires
    })
    if (!saved) return res.status(500).json({ ok: false, error: '凭据提取成功，但写入账号失败' })
    // 写入成功后再结束会话：关闭登录窗口，避免会话卡在 waiting_login
    const cookieCount = result.cookies ? result.cookies.split(';').length : 0
    completeQwenBinding(`账号 ${result.email} 重新绑定成功${cookieCount ? `，已抓取 ${cookieCount} 个 cookie` : '，未抓到 cookie（反爬链可能不完整）'}，登录窗口已关闭`)
    res.json({ ok: true, email: result.email, expires: result.expires, cookieCount, message: `账号 ${result.email} 重新绑定成功` })
  } catch (error) {
    logger.error('qwen confirmBinding 失败', 'QWEN', '', error)
    res.status(500).json({ ok: false, error: error.message })
  }
})

/** POST /qwen/cancelBinding — 关闭登录窗口 */
router.post('/qwen/cancelBinding', adminKeyVerify, async (req, res) => {
  const result = cancelQwenBinding()
  res.status(result.ok ? 200 : 409).json(result)
})

/** GET /qwen/bindingStatus — 前端 2s 轮询 */
router.get('/qwen/bindingStatus', adminKeyVerify, async (req, res) => {
  res.json(getQwenBindingStatus())
})

/**
 * GET /qwen/keeperStatus — 凭据守护（keeper）当前持有的短期凭据状态
 * POST /qwen/keeperRefresh { email } — 主动触发一次刷新（诊断用）
 */
router.get('/qwen/keeperStatus', adminKeyVerify, async (req, res) => {
  try {
    const keeper = require('../providers/qwen/keeper.js')
    res.json({ keepers: keeper.getKeeperStatus() })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

router.post('/qwen/keeperRefresh', adminKeyVerify, async (req, res) => {
  try {
    const { email } = req.body || {}
    if (!email) return res.status(400).json({ error: '缺少目标账号 email' })
    const account = accountManager.accountTokens.find(item => item.email === email)
    if (!account) return res.status(404).json({ error: `账号 ${email} 不存在` })
    const keeper = require('../providers/qwen/keeper.js')
    // force=true：清掉缓存，强制走一次真实的「页面 reload → 换新 token」流程
    if (req.body && req.body.force) keeper.invalidate(email)
    const startedAt = Date.now()
    const fresh = await keeper.ensureCredentials(account)
    if (!fresh) return res.status(503).json({ ok: false, error: '未取到新鲜凭据（登录态可能已失效，或 keeper 启动失败）', elapsedMs: Date.now() - startedAt })
    res.json({
      ok: true,
      email,
      elapsedMs: Date.now() - startedAt,
      expiresInSeconds: fresh.expires - Math.floor(Date.now() / 1000),
      cookieCount: fresh.cookies ? fresh.cookies.split(';').length : 0
    })
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message })
  }
})

/**
 * POST /toggleAccount — 启用 / 停用 Qwen 账号（停用后不参与轮询）
 */
router.post('/toggleAccount', adminKeyVerify, async (req, res) => {
  try {
    const { email, enabled } = req.body || {}
    if (!email) return res.status(400).json({ error: '邮箱不能为空' })
    const ok = await accountManager.setAccountEnabled(email, enabled)
    if (!ok) return res.status(404).json({ error: '账号不存在或状态更新失败' })
    res.json({ ok: true, email, enabled: enabled !== false })
  } catch (error) {
    logger.error('切换账号启停状态失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /resetAccount — 清除 Qwen 账号的冷却与风控标记
 */
router.post('/resetAccount', adminKeyVerify, async (req, res) => {
  try {
    const { email } = req.body || {}
    if (!email) return res.status(400).json({ error: '邮箱不能为空' })
    const account = accountManager.getAllAccountKeys().find(item => item.email === email)
    if (!account) return res.status(404).json({ error: '账号不存在' })
    accountManager.resetAccountFailures(email)
    res.json({ ok: true, email, message: '已解除冷却/风控标记' })
  } catch (error) {
    logger.error('解除账号冷却失败', 'ACCOUNT', '', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /probeAccount — 轻量在线探测单个 Qwen 账号是否可用
 * 只做本地/凭据层检查（令牌有效期、绑定 profile、keeper 取新鲜凭据），不发聊天请求、不触发风控。
 */
router.post('/probeAccount', adminKeyVerify, async (req, res) => {
  try {
    const { email } = req.body || {}
    if (!email) return res.status(400).json({ error: '邮箱不能为空' })
    const account = accountManager.getAllAccountKeys().find(item => item.email === email)
    if (!account) return res.status(404).json({ ok: false, error: '账号不存在' })

    const now = Date.now()
    const tokenExpired = Boolean(account.expires) && Number(account.expires) * 1000 <= now
    const result = { ok: true, email, enabled: account.enabled !== false, tokenExpired, checks: [] }

    if (account.enabled === false) {
      result.checks.push({ name: 'enabled', ok: false, detail: '账号已被手动停用' })
    } else {
      result.checks.push({ name: 'enabled', ok: true, detail: '账号已启用' })
    }

    if (tokenExpired) {
      result.checks.push({ name: 'token', ok: false, detail: 'JWT 已过期，需要刷新或重新绑定' })
    } else if (account.token) {
      const remain = Math.max(0, Math.floor(Number(account.expires || 0) - now / 1000))
      result.checks.push({ name: 'token', ok: true, detail: `JWT 有效，剩余约 ${Math.ceil(remain / 3600)} 小时` })
    } else {
      result.checks.push({ name: 'token', ok: false, detail: '没有可用令牌' })
    }

    try {
      const { profileDirFor } = require('../providers/qwen/auth.js')
      const fs = require('fs')
      const hasProfile = fs.existsSync(profileDirFor(email))
      result.checks.push({ name: 'profile', ok: hasProfile, detail: hasProfile ? '绑定 profile 存在' : '缺少绑定 profile（keeper 无法自愈凭据）' })
      if (hasProfile) {
        const keeper = require('../providers/qwen/keeper.js')
        const fresh = await keeper.ensureCredentials(account)
        if (fresh) {
          const remainSec = Math.max(0, fresh.expires - Math.floor(now / 1000))
          result.checks.push({ name: 'keeper', ok: true, detail: `keeper 已提供新鲜凭据（约 ${Math.ceil(remainSec / 60)} 分钟）` })
        } else {
          result.checks.push({ name: 'keeper', ok: false, detail: 'keeper 未能取到新鲜凭据' })
        }
      }
    } catch (error) {
      result.checks.push({ name: 'keeper', ok: false, detail: error.message })
    }

    const rotatorStats = accountManager.accountRotator.getStats()
    const usage = rotatorStats.usageStats?.[email] || {}
    result.available = result.checks.every(item => item.ok)
    result.cooldown = {
      cooldownEndsAt: usage.cooldownEndsAt || null,
      securityChallengeUntil: usage.securityChallengeUntil || null
    }
    if (usage.cooldownEndsAt && usage.cooldownEndsAt > now) {
      result.available = false
      result.checks.push({ name: 'cooldown', ok: false, detail: `处于冷却期，剩余 ${Math.ceil((usage.cooldownEndsAt - now) / 1000)} 秒` })
    } else if (usage.securityChallengeUntil && usage.securityChallengeUntil > now) {
      result.available = false
      result.checks.push({ name: 'captcha', ok: false, detail: `风控冷却中，剩余 ${Math.ceil((usage.securityChallengeUntil - now) / 1000)} 秒` })
    }

    res.json(result)
  } catch (error) {
    logger.error('探测账号失败', 'ACCOUNT', '', error)
    res.status(500).json({ ok: false, error: error.message })
  }
})

module.exports = router

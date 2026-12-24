const fs = require('fs').promises
const path = require('path')
const config = require('../config/index.js')
const redisClient = require('./redis')
const { logger } = require('./logger')
const { updateJsonAtomic } = require('./json-store.js')

/**
 * 数据持久化管理器
 * 统一处理账户数据的存储和读取
 */
// Debounce 窗口（per-email）写入 stats——避免每次 token 累计都触发文件 I/O
const STATS_PERSIST_DEBOUNCE_MS = 5000
// statsHistory 保留天数，与 account.js 的 STATS_HISTORY_RETENTION_DAYS 一致
const STATS_HISTORY_RETENTION_DAYS = 90

const dateKeyDaysAgo = (days) => {
  const date = new Date()
  date.setDate(date.getDate() - days)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
// 账号字段白名单：partial save 只写这些字段，未传字段沿用磁盘上的最新值
const ACCOUNT_FIELDS = [
  'password',
  'token',
  'expires',
  'proxy',
  'enabled',
  'stats',
  'statsHistory',
  'qwenCookies',
  'qwenAccessToken',
  'qwenAccessTokenExpires'
]

class DataPersistence {
  constructor({ dataFilePath } = {}) {
    // 测试可注入独立路径；生产固定为 data/data.json
    this.dataFilePath = dataFilePath || path.join(__dirname, '../../data/data.json')
    // 每个 email 的待持久化 stats 与定时器（debounce）
    this._statsPersistTimers = new Map()
    this._statsPendingPayload = new Map()
  }

  /**
   * 加载所有账户数据
   * @returns {Promise<Array>} 账户列表
   */
  async loadAccounts() {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return await this._loadFromRedis()
        case 'file':
          return await this._loadFromFile()
        case 'none':
          return await this._loadFromEnv()
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          throw new Error(`不支持的数据保存模式: ${config.dataSaveMode}`)
      }
    } catch (error) {
      logger.error('加载账户数据失败', 'DATA', '', error)
      throw error
    }
  }

  /**
   * 保存单个账户数据
   * @param {string} email - 邮箱
   * @param {Object} accountData - 账户数据
   * @returns {Promise<boolean>} 保存是否成功
   */
  async saveAccount(email, accountData) {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return await this._saveToRedis(email, accountData)
        case 'file':
          return await this._saveToFile(email, accountData)
        case 'none':
          logger.warn('环境变量模式不支持保存账户数据', 'DATA')
          return false
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          throw new Error(`不支持的数据保存模式: ${config.dataSaveMode}`)
      }
    } catch (error) {
      logger.error(`保存账户数据失败 (${email})`, 'DATA', '', error)
      return false
    }
  }

  /**
   * 删除账户。
   * 旧实现只改内存，删除后重启会从 data.json 复原；这里把删除也落到持久化。
   * file 模式在锁内按 email 删除；redis 模式直接 DEL。
   * @param {string} email
   * @returns {Promise<boolean>}
   */
  async deleteAccount(email) {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return await redisClient.deleteAccount(email)
        case 'file':
          await this._mutateDataFile(data => {
            if (Array.isArray(data.accounts)) {
              data.accounts = data.accounts.filter(account => account.email !== email)
            }
            return data
          })
          return true
        case 'none':
          logger.warn('环境变量模式不支持删除账户', 'DATA')
          return false
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          return false
      }
    } catch (error) {
      logger.error(`删除账户数据失败 (${email})`, 'DATA', '', error)
      return false
    }
  }

  /**
   * 加载运行时设置（chat retry config 等）
   * 在 'none' 模式下返回 {}, 因为没有可写存储
   * @returns {Promise<Object>} 设置对象 (空对象表示尚未存储任何值)
   */
  async loadSettings() {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return (await redisClient.getSettings()) || {}
        case 'file':
          return await this._loadSettingsFromFile()
        case 'none':
          return {}
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          return {}
      }
    } catch (error) {
      logger.error('加载运行时设置失败', 'DATA', '', error)
      return {}
    }
  }

  /**
   * 保存运行时设置（部分合并）
   * @param {Object} partial - 要写入的字段
   * @returns {Promise<boolean>} 保存是否成功
   */
  async saveSettings(partial) {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return await redisClient.setSettings(partial)
        case 'file':
          return await this._saveSettingsToFile(partial)
        case 'none':
          logger.warn('环境变量模式不支持保存运行时设置', 'DATA')
          return false
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          return false
      }
    } catch (error) {
      logger.error('保存运行时设置失败', 'DATA', '', error)
      return false
    }
  }

  async _loadSettingsFromFile() {
    const data = await this._readDataFile()
    return (data.settings && typeof data.settings === 'object') ? data.settings : {}
  }

  async _saveSettingsToFile(partial) {
    // 只合并传入字段；在锁内读最新 settings，避免并发保存互相覆盖
    await this._mutateDataFile(data => {
      const current = (data.settings && typeof data.settings === 'object') ? data.settings : {}
      data.settings = { ...current, ...partial }
      return data
    })
    return true
  }

  /**
   * 在锁内基于最新设置做一次读改写。
   * 用于「往数组里增删一项」这类不能整份旧值覆盖的场景（如普通 API Key）。
   * file 模式真正跨进程互斥；redis 模式为 load→mutate→save 的尽力而为。
   * @param {(settings: Object) => Object} mutator 返回新 settings
   * @returns {Promise<boolean>} 是否保存成功
   */
  async mutateSettings(mutator) {
    if (typeof mutator !== 'function') return false
    try {
      switch (config.dataSaveMode) {
        case 'file':
          await this._mutateDataFile(data => {
            const current = (data.settings && typeof data.settings === 'object') ? data.settings : {}
            const next = mutator({ ...current })
            data.settings = (next && typeof next === 'object') ? next : current
            return data
          })
          return true
        case 'redis': {
          const current = (await redisClient.getSettings()) || {}
          const next = mutator({ ...current })
          return await redisClient.setSettings((next && typeof next === 'object') ? next : current)
        }
        case 'none':
          logger.warn('环境变量模式不支持保存运行时设置', 'DATA')
          return false
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          return false
      }
    } catch (error) {
      logger.error('更新设置失败', 'DATA', '', error)
      return false
    }
  }

  /**
   * 批量保存账户数据
   * @param {Array} accounts - 账户列表
   * @returns {Promise<boolean>} 保存是否成功
   */
  async saveAllAccounts(accounts) {
    try {
      switch (config.dataSaveMode) {
        case 'redis':
          return await this._saveAllToRedis(accounts)
        case 'file':
          return await this._saveAllToFile(accounts)
        case 'none':
          logger.warn('环境变量模式不支持保存账户数据', 'DATA')
          return false
        default:
          logger.error(`不支持的数据保存模式: ${config.dataSaveMode}`, 'DATA')
          throw new Error(`不支持的数据保存模式: ${config.dataSaveMode}`)
      }
    } catch (error) {
      logger.error('批量保存账户数据失败', 'DATA', '', error)
      return false
    }
  }

  /**
   * 从 Redis 加载账户数据
   * @private
   */
  async _loadFromRedis() {
    const accounts = await redisClient.getAllAccounts()
    return accounts.length > 0 ? accounts : []
  }

  /**
   * 从文件加载账户数据
   * @private
   */
  async _loadFromFile() {
    const data = await this._readDataFile()
    return data.accounts || []
  }

  /**
   * 从环境变量加载账户数据
   * @private
   */
  async _loadFromEnv() {
    if (!process.env.ACCOUNTS) {
      return []
    }

    const { parseAccountLine } = require('./account-parser')
    const accountTokens = process.env.ACCOUNTS.split(',')
    const accounts = []
    // 解析委托给共用 parser，与后台批量添加保持一致；
    // 注意：这里仅加载凭据，token 在 Account 类中按需登录获取
    for (const item of accountTokens) {
      const parsed = parseAccountLine(item)
      if (parsed) {
        accounts.push({ ...parsed, token: null, expires: null })
      }
    }

    return accounts
  }

  /**
   * 保存到 Redis
   * @private
   */
  async _saveToRedis(email, accountData) {
    return await redisClient.setAccount(email, accountData)
  }

  /**
   * 保存到文件（MERGE 语义）
   * partial save（仅 token、proxy、stats）不应覆盖未传字段——保留 existing 值。
   * 合并发生在跨进程锁内，读取的是磁盘上的最新数据，而不是本进程的旧快照。
   * @private
   */
  async _saveToFile(email, accountData) {
    await this._mutateDataFile(data => {
      if (!Array.isArray(data.accounts)) data.accounts = []
      const existingIndex = data.accounts.findIndex(account => account.email === email)

      // 已删除账号的延迟 stats 写入不能把账号「复活」成只剩统计字段的空壳。
      // 新建账号一定带凭据字段（token/password/qwen cookie 等）；只带 stats 的
      // 写入若目标已不在磁盘上，直接丢弃。
      const credentialFields = ['password', 'token', 'qwenCookies', 'qwenAccessToken']
      const hasCredential = credentialFields.some(field => {
        const value = accountData[field]
        return value !== undefined && value !== null && value !== ''
      })
      if (existingIndex === -1 && !hasCredential) {
        logger.warn(`跳过已不存在账号 ${email} 的非凭据写入，避免复活空壳账号`, 'DATA')
        return data
      }

      const existing = existingIndex !== -1 ? data.accounts[existingIndex] : {}
      const merged = { ...existing, email }

      // 仅写入显式传入的字段；未传字段保留 existing 值。stats 同理——
      // 避免 token refresh / proxy update 的 partial save 把累计 stats 清零
      for (const field of ACCOUNT_FIELDS) {
        if (accountData[field] !== undefined) {
          merged[field] = field === 'proxy' ? (accountData[field] ?? null) : accountData[field]
        }
      }
      if (accountData.enabled !== undefined) {
        merged.enabled = accountData.enabled !== false
      }

      if (existingIndex !== -1) {
        data.accounts[existingIndex] = merged
      } else {
        data.accounts.push(merged)
      }
      return data
    })
    return true
  }

  /**
   * 批量保存到 Redis
   * @private
   */
  async _saveAllToRedis(accounts) {
    let successCount = 0
    for (const account of accounts) {
      const success = await this._saveToRedis(account.email, account)
      if (success) successCount++
    }
    return successCount === accounts.length
  }

  /**
   * 批量保存到文件
   *
   * 语义：只更新磁盘上已存在的账号，绝不新增或删除账号。
   * 当前唯一调用点是每日 00:00 的 stats 归档/清零；如果某个 worker 拿着
   * 删除前的旧快照，不能把已删账号写回来，也不能抹掉别人新增的账号或 settings。
   * @private
   */
  async _saveAllToFile(accounts) {
    const incoming = Array.isArray(accounts) ? accounts : []
    await this._mutateDataFile(data => {
      const current = Array.isArray(data.accounts) ? data.accounts : []
      const byEmail = new Map(current.map(account => [account.email, account]))
      let skipped = 0

      for (const account of incoming) {
        if (!account || !account.email) continue
        // 账号已被其他进程删除：跳过，避免用旧快照复活
        if (!byEmail.has(account.email)) {
          skipped++
          continue
        }
        const existing = byEmail.get(account.email)
        const merged = { ...existing, email: account.email }
        // 批量路径沿用旧行为：列表中显式给出的字段覆盖对应字段
        for (const field of ACCOUNT_FIELDS) {
          if (account[field] !== undefined) {
            merged[field] = field === 'proxy' ? (account[field] ?? null) : account[field]
          }
        }
        merged.enabled = account.enabled !== false

        // statsHistory 用并集：空闲 worker 的内存历史可能为空，
        // 直接覆盖会把其他 worker 刚归档的昨日数据抹掉。
        // 同时按保留天数清理磁盘上遗留的过期日期。
        const cutoff = dateKeyDaysAgo(STATS_HISTORY_RETENTION_DAYS)
        const history = {
          ...(existing && existing.statsHistory && typeof existing.statsHistory === 'object' ? existing.statsHistory : {}),
          ...(account.statsHistory && typeof account.statsHistory === 'object' ? account.statsHistory : {})
        }
        for (const key of Object.keys(history)) {
          if (key < cutoff) delete history[key]
        }
        merged.statsHistory = history

        byEmail.set(account.email, merged)
      }

      if (skipped > 0) {
        logger.warn(`批量保存跳过 ${skipped} 个已不存在于磁盘的账号（可能已被其他进程删除）`, 'DATA')
      }

      data.accounts = [...byEmail.values()]
      return data
    })
    return true
  }

  /**
   * 调度 per-account daily stats 持久化（debounce 5 秒）
   * 高频 accumulateStats 调用合并为单次 I/O——重复调用替换上一个 timer
   * dataSaveMode='none' 时不写盘，返回 false
   * @param {string} email - 邮箱地址
   * @param {Object} stats - 完整 stats 对象 { chat: {input,output}, cli: {calls,input,output} }
   * @returns {boolean} 是否调度成功
   */
  saveAccountStats(email, stats) {
    if (config.dataSaveMode === 'none') {
      return false
    }
    if (!email || !stats) {
      return false
    }

    // 替换 pending payload 与 timer
    this._statsPendingPayload.set(email, stats)
    const prev = this._statsPersistTimers.get(email)
    if (prev) clearTimeout(prev)

    const timer = setTimeout(async () => {
      this._statsPersistTimers.delete(email)
      const payload = this._statsPendingPayload.get(email)
      this._statsPendingPayload.delete(email)
      if (!payload) return
      try {
        await this.saveAccount(email, { stats: payload })
      } catch (error) {
        logger.error(`stats 持久化失败 (${email})`, 'STATS', '', error)
      }
    }, STATS_PERSIST_DEBOUNCE_MS)

    this._statsPersistTimers.set(email, timer)
    return true
  }

  /**
   * 取消某个账号尚未落盘的延迟 stats 写入。
   * 删除账号时必须调用：否则 5 秒计时器到点后会把刚删除的账号写回磁盘。
   * @param {string} email
   * @returns {boolean} 是否取消了待写入任务
   */
  cancelPendingStats(email) {
    if (!email) return false
    const timer = this._statsPersistTimers.get(email)
    const hadPending = Boolean(timer) || this._statsPendingPayload.has(email)
    if (timer) clearTimeout(timer)
    this._statsPersistTimers.delete(email)
    this._statsPendingPayload.delete(email)
    return hadPending
  }

  /**
   * 读取主数据文件；文件不存在时按约定返回默认结构。
   * 不做自动写盘——首次创建也放进 updateJsonAtomic 的锁里，
   * 避免多进程启动时同时创建/覆盖。
   * @private
   */
  async _readDataFile() {
    try {
      const fileContent = await fs.readFile(this.dataFilePath, 'utf-8')
      return JSON.parse(fileContent)
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { defaultHeaders: null, defaultCookie: null, accounts: [] }
      }
      throw error
    }
  }

  /**
   * 在跨进程锁内执行一次 data.json 事务。
   * @private
   */
  async _mutateDataFile(mutator) {
    return updateJsonAtomic(this.dataFilePath, mutator)
  }
}

module.exports = DataPersistence

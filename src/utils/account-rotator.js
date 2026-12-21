const { logger } = require('./logger')

/** 错误分类——用于账号健康展示与自动恢复策略 */
const ERROR_TYPES = Object.freeze({
  CAPTCHA: 'captcha',
  TOKEN_INVALID: 'token_invalid',
  RATE_LIMIT: 'rate_limit',
  TRANSPORT: 'transport',
  HTTP: 'http'
})

// 视为传输层错误的 err.code（axios/Node 网络层）
const TRANSPORT_ERROR_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNABORTED', 'ENOTFOUND',
  'EAI_AGAIN', 'EPROTO', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ABORT_ERR'
])

const SECURITY_CHALLENGE_CODE = 'UPSTREAM_SECURITY_CHALLENGE'

/**
 * 按错误码归类错误类型
 * @param {string|number} [code] - HTTP status 或 transport err.code
 * @returns {string} ERROR_TYPES 之一
 */
const classifyErrorCode = (code) => {
  if (code === SECURITY_CHALLENGE_CODE) return ERROR_TYPES.CAPTCHA
  if (typeof code === 'string' && TRANSPORT_ERROR_CODES.has(code.toUpperCase())) return ERROR_TYPES.TRANSPORT
  const numeric = Number(code)
  if (Number.isFinite(numeric) && code !== '' && code !== null) {
    if (numeric === 401) return ERROR_TYPES.TOKEN_INVALID
    if (numeric === 403) return ERROR_TYPES.CAPTCHA // 403 多为 WAF/风控拦截
    if (numeric === 429) return ERROR_TYPES.RATE_LIMIT
  }
  return ERROR_TYPES.HTTP
}

/**
 * 账户轮询管理器
 * 负责账户的轮询选择和负载均衡
 */
class AccountRotator {
  constructor() {
    this.accounts = []
    this.currentIndex = 0
    this.lastUsedTimes = new Map() // 记录每个账户的最后使用时间
    this.failureCounts = new Map() // 记录每个账户的失败次数（仅传输层失败累积，触发 cooldown）
    this.lastErrorAt = new Map() // 最近一次错误的时间戳（用于 UI warn 指示，含 HTTP 4xx/5xx）
    this.lastErrorCode = new Map() // 最近一次错误码（HTTP status 或 transport err.code）
    this.lastErrorType = new Map() // 最近一次错误分类（ERROR_TYPES）
    this.cooldownStartedAt = new Map() // 进入 cooldown 的起始时间戳（failureCounts 达阈值时刻）
    this.securityChallengeUntil = new Map() // 上游风控验证冷却截止时间（CAPTCHA 期间跳过选取）
    this.requestCount = new Map() // 进程内累计选取次数（健康统计）
    this.successCount = new Map() // 进程内累计成功次数（健康统计）
    this.errorCount = new Map() // 进程内累计错误次数（健康统计）
    this.maxFailures = 3 // 最大失败次数
    this.cooldownPeriod = 5 * 60 * 1000 // 5分钟冷却期
    this.securityChallengePeriod = 10 * 60 * 1000 // 上游风控冷却期 10 分钟
  }

  /**
   * 设置账户列表
   * @param {Array} accounts - 账户列表
   */
  setAccounts(accounts) {
    if (!Array.isArray(accounts)) {
      logger.error('账户列表必须是数组', 'ACCOUNT')
      throw new Error('账户列表必须是数组')
    }
    
    this.accounts = [...accounts]
    this.currentIndex = 0
    
    // 清理不存在账户的记录
    this._cleanupRecords()
  }

  /**
   * 获取下一个可用的账户对象
   * @returns {Object|null} 账户对象或 null
   */
  getNextAccount() {
    if (this.accounts.length === 0) {
      logger.error('没有可用的账户', 'ACCOUNT')
      return null
    }

    const availableAccounts = this._getAvailableAccounts()
    if (availableAccounts.length === 0) {
      logger.warn('所有账户都不可用，使用轮询策略', 'ACCOUNT')
      return this._getAccountByRoundRobin()
    }

    // 从可用账户中选择最少使用的
    const selectedAccount = this._selectLeastUsedAccount(availableAccounts)
    this._recordUsage(selectedAccount.email)

    return selectedAccount
  }

  /**
   * 获取下一个可用的账户令牌（向后兼容的便捷方法）
   * @returns {string|null} 账户令牌或null
   */
  getNextToken() {
    const account = this.getNextAccount()
    return account ? account.token : null
  }

  /**
   * 根据邮箱获取账户对象
   * @param {string} email - 邮箱地址
   * @returns {Object|null} 账户对象或 null
   */
  getAccountByEmail(email) {
    const account = this.accounts.find(acc => acc.email === email)
    if (!account) {
      logger.error(`未找到邮箱为 ${email} 的账户`, 'ACCOUNT')
      return null
    }

    if (!this._isAccountAvailable(account)) {
      logger.warn(`账户 ${email} 当前不可用`, 'ACCOUNT')
      return null
    }

    this._recordUsage(email)
    return account
  }

  /**
   * 获取指定邮箱的账户令牌（向后兼容的便捷方法）
   * @param {string} email - 邮箱地址
   * @returns {string|null} 账户令牌或null
   */
  getTokenByEmail(email) {
    const account = this.getAccountByEmail(email)
    return account ? account.token : null
  }

  /**
   * 记录账户传输层失败（影响 cooldown）
   * 仅在传输层错误（timeout/ECONNRESET 等）调用——HTTP 4xx/5xx 走 recordError
   * @param {string} email - 邮箱地址
   * @param {string|number} [code] - 错误码（err.code 或 HTTP status），用于 UI warn
   * @param {string} [type] - 错误分类（缺省按 code 自动归类）
   */
  recordFailure(email, code, type) {
    const currentFailures = this.failureCounts.get(email) || 0
    const nextFailures = currentFailures + 1
    this.failureCounts.set(email, nextFailures)

    // 同时填充 warn 指示状态（recordFailure 是 recordError 的超集）
    this.lastErrorAt.set(email, Date.now())
    if (code !== undefined && code !== null) {
      this.lastErrorCode.set(email, code)
    }
    this.lastErrorType.set(email, type || classifyErrorCode(code))
    this.errorCount.set(email, (this.errorCount.get(email) || 0) + 1)

    // 达到阈值的瞬间标记 cooldown 起点（独立于 lastUsedTimes，CLI-only 失败也正确）
    if (nextFailures >= this.maxFailures && !this.cooldownStartedAt.has(email)) {
      this.cooldownStartedAt.set(email, Date.now())
      logger.warn(`账户 ${email} 失败次数达到上限，将进入冷却期`, 'ACCOUNT')
    }
  }

  /**
   * 记录账户错误（仅用于 UI warn 指示，不影响 cooldown）
   * HTTP 4xx/5xx 走这里——上游主动拒绝，账户本身有效，不应进入 cooldown
   * @param {string} email - 邮箱地址
   * @param {string|number} [code] - HTTP status 或错误码
   * @param {string} [type] - 错误分类（缺省按 code 自动归类）
   */
  recordError(email, code, type) {
    this.lastErrorAt.set(email, Date.now())
    if (code !== undefined && code !== null) {
      this.lastErrorCode.set(email, code)
    }
    this.lastErrorType.set(email, type || classifyErrorCode(code))
    this.errorCount.set(email, (this.errorCount.get(email) || 0) + 1)
  }

  /**
   * 标记账户触发上游安全验证（CAPTCHA/风控）
   * 冷却期内 _isAccountAvailable 返回 false，轮询自动跳过该账户
   * @param {string} email - 邮箱地址
   */
  recordSecurityChallenge(email) {
    if (!email) return
    this.securityChallengeUntil.set(email, Date.now() + this.securityChallengePeriod)
    this.lastErrorAt.set(email, Date.now())
    this.lastErrorCode.set(email, SECURITY_CHALLENGE_CODE)
    this.lastErrorType.set(email, ERROR_TYPES.CAPTCHA)
    this.errorCount.set(email, (this.errorCount.get(email) || 0) + 1)
    logger.warn(`账户 ${email} 触发上游安全验证，${Math.round(this.securityChallengePeriod / 60000)} 分钟内跳过选取`, 'ACCOUNT')
  }

  /**
   * 记录一次成功请求——清除 warn 指示并累计健康计数
   * @param {string} email - 邮箱地址
   */
  recordSuccess(email) {
    if (!email) return
    this.successCount.set(email, (this.successCount.get(email) || 0) + 1)
    this.lastErrorAt.delete(email)
    this.lastErrorCode.delete(email)
    this.lastErrorType.delete(email)
  }

  /**
   * 重置账户失败计数（清除 cooldown 与风控冷却）
   * 注意：不清理 lastErrorAt/lastErrorCode——它们由 endpoint 的 15 分钟窗口管理
   * @param {string} email - 邮箱地址
   */
  resetFailures(email) {
    this.failureCounts.delete(email)
    this.cooldownStartedAt.delete(email)
    this.securityChallengeUntil.delete(email)
  }

  /**
   * 获取账户统计信息
   * @returns {Object} 统计信息
   */
  getStats() {
    const total = this.accounts.length
    const available = this._getAvailableAccounts().length
    const inCooldown = total - available
    
    const usageStats = {}
    this.accounts.forEach(account => {
      const email = account.email
      const cooldownStart = this.cooldownStartedAt.get(email)
      usageStats[email] = {
        failures: this.failureCounts.get(email) || 0,
        lastUsed: this.lastUsedTimes.get(email) || null,
        available: this._isAccountAvailable(account),
        lastErrorAt: this.lastErrorAt.get(email) || null,
        lastErrorCode: this.lastErrorCode.get(email) || null,
        lastErrorType: this.lastErrorType.get(email) || null,
        cooldownEndsAt: cooldownStart ? cooldownStart + this.cooldownPeriod : null,
        securityChallengeUntil: this.securityChallengeUntil.get(email) || null,
        requests: this.requestCount.get(email) || 0,
        successes: this.successCount.get(email) || 0,
        errors: this.errorCount.get(email) || 0
      }
    })

    return {
      total,
      available,
      inCooldown,
      currentIndex: this.currentIndex,
      usageStats
    }
  }

  /**
   * 获取可用账户列表
   * @private
   */
  _getAvailableAccounts() {
    return this.accounts.filter(account => this._isAccountAvailable(account))
  }

  /**
   * 检查账户是否可用
   * @param {Object} account - 账户对象
   * @returns {boolean} 是否可用
   * @private
   */
  _isAccountAvailable(account) {
    if (!account.token) {
      return false
    }

    // 用户手动停用的账号：不参与轮询（保留凭据与统计，可随时重新启用）
    if (account.enabled === false) {
      return false
    }

    // 凭据无法自愈（如 qwen 账号没有绑定 profile，keeper 供不了新鲜 token）：
    // 跳过它，避免轮询把请求派给注定失败的账号。重新绑定后该标记会被清除。
    if (account.credentialsUnavailable) {
      return false
    }

    // 基于 cooldownStartedAt（显式标记）而非 lastUsedTimes——
    // 后者对 CLI-only 失败不更新，导致 cooldown 计算不准
    const cooldownStart = this.cooldownStartedAt.get(account.email)
    if (cooldownStart) {
      if (Date.now() - cooldownStart < this.cooldownPeriod) {
        return false // 仍在冷却期
      }
      // 冷却期结束，清理 cooldown 标记与失败计数（lastError* 不动，由 endpoint 管理 warn 窗口）
      this.cooldownStartedAt.delete(account.email)
      this.failureCounts.delete(account.email)
    }

    // 上游风控（CAPTCHA）冷却期——期间跳过选取，到期自动恢复
    const challengeUntil = this.securityChallengeUntil.get(account.email)
    if (challengeUntil) {
      if (Date.now() < challengeUntil) {
        return false
      }
      this.securityChallengeUntil.delete(account.email)
    }

    return true
  }

  /**
   * 选择最少使用的账户
   * @param {Array} accounts - 可用账户列表
   * @returns {Object} 选中的账户
   * @private
   */
  _selectLeastUsedAccount(accounts) {
    if (accounts.length === 1) {
      return accounts[0]
    }

    // 按最后使用时间排序，选择最久未使用的
    return accounts.reduce((least, current) => {
      const leastLastUsed = this.lastUsedTimes.get(least.email) || 0
      const currentLastUsed = this.lastUsedTimes.get(current.email) || 0
      
      return currentLastUsed < leastLastUsed ? current : least
    })
  }

  /**
   * 轮询策略获取账户对象
   * @returns {Object|null} 账户对象或null
   * @private
   */
  _getAccountByRoundRobin() {
    if (this.currentIndex >= this.accounts.length) {
      this.currentIndex = 0
    }

    const account = this.accounts[this.currentIndex]
    this.currentIndex++

    if (account && account.token) {
      this._recordUsage(account.email)
      return account
    }

    // 如果当前账户无效，尝试下一个
    if (this.currentIndex < this.accounts.length) {
      return this._getAccountByRoundRobin()
    }

    return null
  }

  /**
   * 记录账户使用（每次实际选取一个账户即计一次请求）
   * @param {string} email - 邮箱地址
   * @private
   */
  _recordUsage(email) {
    this.lastUsedTimes.set(email, Date.now())
    this.requestCount.set(email, (this.requestCount.get(email) || 0) + 1)
  }

  /**
   * 清理不存在账户的记录
   * @private
   */
  _cleanupRecords() {
    const currentEmails = new Set(this.accounts.map(acc => acc.email))

    const maps = [
      this.failureCounts,
      this.lastUsedTimes,
      this.lastErrorAt,
      this.lastErrorCode,
      this.lastErrorType,
      this.cooldownStartedAt,
      this.securityChallengeUntil,
      this.requestCount,
      this.successCount,
      this.errorCount
    ]
    for (const map of maps) {
      for (const email of map.keys()) {
        if (!currentEmails.has(email)) {
          map.delete(email)
        }
      }
    }
  }

  /**
   * 重置所有统计数据
   */
  reset() {
    this.currentIndex = 0
    this.lastUsedTimes.clear()
    this.failureCounts.clear()
    this.lastErrorAt.clear()
    this.lastErrorCode.clear()
    this.lastErrorType.clear()
    this.cooldownStartedAt.clear()
    this.securityChallengeUntil.clear()
    this.requestCount.clear()
    this.successCount.clear()
    this.errorCount.clear()
  }
}

AccountRotator.ERROR_TYPES = ERROR_TYPES
AccountRotator.SECURITY_CHALLENGE_CODE = SECURITY_CHALLENGE_CODE
AccountRotator.classifyErrorCode = classifyErrorCode

module.exports = AccountRotator

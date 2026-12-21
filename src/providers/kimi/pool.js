const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { logger } = require('../../utils/logger')
const { writeJsonAtomicSync } = require('../../utils/json-store.js')

const KIMI_DATA_FILE = path.join(__dirname, '../../../data/kimi-accounts.json')
const TOKEN_MASK = '••••••••'
const normalizeToken = token => String(token || '').trim()
const hashToken = token => crypto.createHash('sha256').update(token).digest('hex').slice(0, 16)
const createStats = () => ({ chat: { input: 0, output: 0 } })
// 与 qwen accountManager 的日期 key 同格式（服务器本地时区），保证统计页区间对齐
const dailyKey = (offsetDays = 0) => {
    const d = new Date(); d.setDate(d.getDate() + offsetDays)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const HISTORY_RETENTION_DAYS = 90
// 会员墙标记的持久化上限：超过该时长的旧标记在启动时丢弃并重新探测
// （用户可能已在此期间升级会员，不能让你买的会员被一条旧标记一直挡着）
const MODEL_BLOCK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const createStatsHistory = () => ({ [dailyKey()]: { chat: { input: 0, output: 0 } } })
const pruneStatsHistory = history => {
    const cutoff = dailyKey(-HISTORY_RETENTION_DAYS)
    for (const key of Object.keys(history)) { if (key < cutoff) delete history[key] }
    return history
}

/**
 * Kimi 网页账号池。
 * 与 Qwen/z.ai 的账号数据、轮询状态完全隔离；refresh token 永不通过 API 返回。
 */
class KimiAccountPool {
    constructor() {
        this.accounts = []
        this.cursor = 0
        this.inFlight = new Map()
        this.cooldowns = new Map()
        // 会员墙标记：账号 × 上游模型 key → 上游明确要求升级订阅时记下，避免重复撞击与误冷却（内存态，重启后首次调用会重新探测）
        this.modelBlocks = new Map()
        this.isInitialized = false
        this.loadFailure = null        // 账号文件读取/解析失败原因；非空时禁止写盘
        this._initPromise = this._initialize()
    }

    async _initialize() {
        try {
            this.accounts = await this._loadFromFile()
            const envToken = normalizeToken(process.env.KIMI_REFRESH_TOKEN || process.env.KIMI_TOKEN)
            if (envToken && !this.accounts.some(account => account.tokenFingerprint === hashToken(envToken))) {
                this.accounts.push(this._buildAccount(envToken, 'env'))
            }
            this._normalizeAccounts()
            this._hydrateModelBlocks()
            this._persist()
            this.isInitialized = true
            logger.success(`Kimi 账号池初始化完成，共 ${this.accounts.length} 个账号`, 'KIMI')
        } catch (error) {
            this.isInitialized = false
            logger.error('Kimi 账号池初始化失败', 'KIMI', '', error)
        }
    }

    async ready() { await this._initPromise; return this.isInitialized }

    _loadFromFile() {
        return new Promise(resolve => fs.readFile(KIMI_DATA_FILE, 'utf8', (error, content) => {
            // 文件不存在 = 首次启动，空池属正常状态，照常允许写盘
            if (error) {
                if (error.code !== 'ENOENT') {
                    this.loadFailure = `读取账号文件失败（${error.code || error.message}）`
                    logger.error(`Kimi ${this.loadFailure}，本次运行不写盘以免覆盖原文件`, 'KIMI')
                }
                return resolve([])
            }
            try {
                const parsed = JSON.parse(content)
                resolve(Array.isArray(parsed.accounts) ? parsed.accounts : [])
            } catch (parseError) {
                // 解析失败：先把坏文件改名留证，再锁死写盘，
                // 避免 _initialize 末尾的 _persist() 用空池覆盖掉可能还能抢救的文件
                const backup = `${KIMI_DATA_FILE}.corrupt-${Date.now()}`
                try {
                    fs.renameSync(KIMI_DATA_FILE, backup)
                    this.loadFailure = `账号文件解析失败，原文件已保留为 ${path.basename(backup)}`
                } catch (renameError) {
                    this.loadFailure = `账号文件解析失败且改名失败（${renameError.message}）`
                }
                logger.error(`Kimi ${this.loadFailure}: ${parseError.message}；已禁止写盘，请修复或删除坏文件后重启`, 'KIMI')
                resolve([])
            }
        }))
    }

    _normalizeAccounts() {
        const seen = new Set()
        this.accounts = this.accounts.filter(account => account && (account.refreshToken || account.token)).map(account => {
            const token = normalizeToken(account.refreshToken || account.token)
            const fingerprint = hashToken(token)
            if (seen.has(fingerprint)) return null
            seen.add(fingerprint)
            return {
                id: account.id || `kimi-${fingerprint}`,
                email: account.email || '',
                display_name: account.display_name || account.name || `Kimi ${fingerprint.slice(0, 6)}`,
                refreshToken: token,
                accessToken: account.accessToken || account.cached_access_token || '',
                accessTokenExpires: Number(account.accessTokenExpires || account.cached_access_expires_at || 0) || 0,
                source: account.source || 'manual',
                enabled: account.enabled !== false,
                tokenFingerprint: fingerprint,
                stats: account.stats && typeof account.stats === 'object' ? account.stats : createStats(),
                statsHistory: account.statsHistory && typeof account.statsHistory === 'object' ? pruneStatsHistory(account.statsHistory) : {},
                modelBlocks: Array.isArray(account.modelBlocks) ? account.modelBlocks.filter(block => block && block.modelKey) : [],
                createdAt: account.createdAt || Date.now(),
                updatedAt: account.updatedAt || Date.now()
            }
        }).filter(Boolean)
        this.cursor = this.accounts.length ? this.cursor % this.accounts.length : 0
    }

    _buildAccount(refreshToken, source = 'manual', metadata = {}) {
        const token = normalizeToken(refreshToken)
        const fingerprint = hashToken(token)
        return {
            id: metadata.id || `kimi-${fingerprint}`,
            email: metadata.email || '',
            display_name: metadata.displayName || metadata.email?.split('@')[0] || `Kimi ${fingerprint.slice(0, 6)}`,
            refreshToken: token,
            accessToken: metadata.accessToken || '',
            accessTokenExpires: Number(metadata.accessTokenExpires) || 0,
            source,
            enabled: true,
            tokenFingerprint: fingerprint,
            stats: createStats(),
            statsHistory: {},
            modelBlocks: [],
            createdAt: Date.now(),
            updatedAt: Date.now()
        }
    }

    _persist() {
        if (this.loadFailure) {
            logger.warn(`Kimi 跳过写盘（${this.loadFailure}），避免用空池覆盖原文件`, 'KIMI')
            return
        }
        try {
            fs.mkdirSync(path.dirname(KIMI_DATA_FILE), { recursive: true })
                const payload = {
                    version: 1,
                    accounts: this.accounts.map(account => ({
                        id: account.id, email: account.email, display_name: account.display_name,
                        refreshToken: account.refreshToken, accessToken: account.accessToken || '',
                        accessTokenExpires: account.accessTokenExpires || 0, source: account.source,
                        enabled: account.enabled !== false, tokenFingerprint: account.tokenFingerprint,
                        stats: account.stats || createStats(), statsHistory: account.statsHistory || {},
                        modelBlocks: (account.modelBlocks || []).map(block => ({ modelKey: block.modelKey, reason: block.reason, at: block.at })),
                        createdAt: account.createdAt, updatedAt: account.updatedAt
                    }))
                }
            writeJsonAtomicSync(KIMI_DATA_FILE, payload, { mode: 0o600 })
        } catch (error) { logger.error(`Kimi 账号持久化失败: ${error.message}`, 'KIMI') }
    }

    _usageKey(account) { return account.id }

    _publicAccount(account) {
        const key = this._usageKey(account)
        const usage = account.usage || {}
        return {
            id: account.id, email: account.email || null, display_name: account.display_name,
            source: account.source, enabled: account.enabled !== false, token: TOKEN_MASK,
            hasRefreshToken: Boolean(account.refreshToken), accessTokenExpires: account.accessTokenExpires || null,
            createdAt: account.createdAt, updatedAt: account.updatedAt, stats: account.stats || createStats(),
            usage: { ...usage, inFlight: this.inFlight.get(key) || 0, cooldownEndsAt: this.cooldowns.get(key) || null }
        }
    }

    getAllAccounts() { return this.accounts }
    getPublicAccounts() { return this.accounts.map(account => this._publicAccount(account)) }

    /** 轻量、稳定的 round-robin：不会因单次请求重置游标。 */
    getEnabledAccounts() { return this.accounts.filter(account => account.enabled !== false) }

    acquire(allowedAccountIds = null) {
        if (!this.isInitialized) return null
        const now = Date.now()
        const allowed = allowedAccountIds ? new Set(allowedAccountIds) : null
        const eligible = this.accounts.filter(account => account.enabled !== false && (!allowed || allowed.has(account.id)) && (!this.cooldowns.get(account.id) || this.cooldowns.get(account.id) <= now))
        if (!eligible.length) return null
        for (let offset = 0; offset < this.accounts.length; offset++) {
            const index = (this.cursor + offset) % this.accounts.length
            const account = this.accounts[index]
            if (eligible.includes(account)) {
                this.cursor = (index + 1) % this.accounts.length
                this.inFlight.set(account.id, (this.inFlight.get(account.id) || 0) + 1)
                return account
            }
        }
        return null
    }

    release(account, { success = true, cooldownMs = 0, usage = null } = {}) {
        if (!account) return
        const key = account.id
        const count = Math.max((this.inFlight.get(key) || 1) - 1, 0)
        if (count) this.inFlight.set(key, count); else this.inFlight.delete(key)
        if (cooldownMs > 0) this.cooldowns.set(key, Date.now() + cooldownMs)
        if (usage) this.accumulateStats(key, usage)
        account.usage = account.usage || {}
        account.usage.lastUsedAt = Date.now()
        account.usage.lastResult = success ? 'success' : 'error'
        account.updatedAt = Date.now()
        this._persist()
    }

    getAccount() { return this.acquire() }

    addRefreshToken(refreshToken, metadata = {}) {
        const token = normalizeToken(refreshToken)
        if (token.length < 12) return { ok: false, error: 'Kimi refresh token 格式过短' }
        const fingerprint = hashToken(token)
        const existing = this.accounts.find(account => account.tokenFingerprint === fingerprint || (metadata.email && account.email === metadata.email))
        if (existing) {
            existing.refreshToken = token; existing.tokenFingerprint = fingerprint
            if (metadata.email) existing.email = metadata.email
            if (metadata.displayName) existing.display_name = metadata.displayName
            if (metadata.accessToken) existing.accessToken = metadata.accessToken
            if (metadata.accessTokenExpires) existing.accessTokenExpires = Number(metadata.accessTokenExpires) || 0
            existing.enabled = true; existing.updatedAt = Date.now(); this.clearModelBlocks(existing.id); this._persist()
            return { ok: true, updated: true, account: this._publicAccount(existing) }
        }
        const account = this._buildAccount(token, metadata.source || 'manual', metadata)
        this.accounts.push(account); this._persist()
        logger.success(`Kimi 账号已加入账号池: ${account.display_name}`, 'KIMI')
        return { ok: true, updated: false, account: this._publicAccount(account) }
    }

    updateRefreshToken(id, refreshToken) {
        const account = this.accounts.find(item => item.id === id || item.email === id)
        const token = normalizeToken(refreshToken)
        if (!account) return { ok: false, error: 'Kimi 账号不存在' }
        if (token.length < 12) return { ok: false, error: 'Kimi refresh token 格式过短' }
        account.refreshToken = token; account.tokenFingerprint = hashToken(token); account.accessToken = ''; account.accessTokenExpires = 0; account.enabled = true; account.updatedAt = Date.now(); this.clearModelBlocks(account.id); this._persist()
        return { ok: true }
    }

    removeAccount(id) {
        const index = this.accounts.findIndex(account => account.id === id || account.email === id)
        if (index === -1) return { ok: false, error: 'Kimi 账号不存在' }
        const [removed] = this.accounts.splice(index, 1); this.inFlight.delete(removed.id); this.cooldowns.delete(removed.id); this.clearModelBlocks(removed.id); this._persist()
        return { ok: true }
    }

    setEnabled(id, enabled) {
        const account = this.accounts.find(item => item.id === id || item.email === id)
        if (!account) return { ok: false, error: 'Kimi 账号不存在' }
        account.enabled = Boolean(enabled); account.updatedAt = Date.now(); this._persist(); return { ok: true }
    }

    updateAccessToken(id, accessToken, expiresAt = 0) {
        const account = this.accounts.find(item => item.id === id)
        if (!account || !accessToken) return
        account.accessToken = accessToken; account.accessTokenExpires = Number(expiresAt) || 0; account.updatedAt = Date.now(); this._persist()
    }

    accumulateStats(id, delta = {}) {
        const account = this.accounts.find(item => item.id === id || item.email === id)
        if (!account) return
        const input = Number(delta.input) || 0
        const output = Number(delta.output) || 0
        account.stats = account.stats || createStats(); account.stats.chat = account.stats.chat || { input: 0, output: 0 }
        account.stats.chat.input += input; account.stats.chat.output += output; account.updatedAt = Date.now()
        // 每日历史：写入当天桶并滚动清理（统计页 /api/statsHistory 数据源）
        account.statsHistory = account.statsHistory || {}
        const key = dailyKey()
        const bucket = account.statsHistory[key] = account.statsHistory[key] || { chat: { input: 0, output: 0 } }
        bucket.chat = bucket.chat || { input: 0, output: 0 }
        bucket.chat.input += input; bucket.chat.output += output
        pruneStatsHistory(account.statsHistory)
        this._persist()
    }

    /** 统计页伪账号视图：kimi:<名称>，history 为深拷贝避免调用方拿到可变引用 */
    getDailyHistoryAccounts() {
        return this.accounts.map(account => {
            const history = {}
            const src = account.statsHistory || {}
            for (const key of Object.keys(src)) {
                const chat = src[key]?.chat || {}
                history[key] = { chat: { input: Number(chat.input) || 0, output: Number(chat.output) || 0 } }
            }
            return { email: `kimi:${account.display_name || account.id}`, history }
        })
    }

    /**
     * 启动时把账号上的会员墙标记恢复进内存（过滤超过 7 天的旧标记）。
     * 没有这一步，重启后标记清空，被墙的模型会重新出现在 /v1/models 里。
     */
    _hydrateModelBlocks() {
        const now = Date.now()
        for (const account of this.accounts) {
            const fresh = []
            for (const block of account.modelBlocks || []) {
                if (!block || !block.modelKey) continue
                if (block.at && now - block.at > MODEL_BLOCK_MAX_AGE_MS) continue
                this.modelBlocks.set(this._modelBlockKey(account.id, block.modelKey), { reason: block.reason || '需要 Kimi 会员订阅', at: block.at || now })
                fresh.push(block)
            }
            account.modelBlocks = fresh
        }
    }

    markCooldown(account, ms = 30_000) { if (account) this.cooldowns.set(account.id, Date.now() + Math.max(ms, 0)) }

    /** 清除账号冷却标记（手动恢复用） */
    clearCooldown(id) {
        const account = this.accounts.find(item => item.id === id || item.email === id)
        if (!account) return { ok: false, error: 'Kimi 账号不存在' }
        this.cooldowns.delete(account.id)
        this.clearModelBlocks(account.id)
        return { ok: true }
    }

    _modelBlockKey(accountId, modelKey) { return `${accountId}::${String(modelKey || '').toLowerCase()}` }

    /** 该账号在这个模型上是否已被上游判定为「需要订阅」 */
    isModelBlocked(accountId, modelKey) { return Boolean(accountId && modelKey) && this.modelBlocks.has(this._modelBlockKey(accountId, modelKey)) }

    /**
     * 记录会员墙：上游对免费账号返回 paywall.needUpgrade 时调用。
     * 只标记「账号 × 模型」，不做账号冷却——模型无权限不代表账号不可用，
     * 冷却会连累同一账号下本来能用的免费模型（如 Instant）。
     */
    markModelBlocked(accountId, modelKey, reason = '需要 Kimi 会员订阅') {
        if (!accountId || !modelKey) return
        const key = String(modelKey).toLowerCase()
        const record = { modelKey: key, reason, at: Date.now() }
        this.modelBlocks.set(this._modelBlockKey(accountId, key), record)
        const account = this.accounts.find(item => item.id === accountId)
        if (account) {
            account.modelBlocks = (account.modelBlocks || []).filter(block => block && block.modelKey !== key)
            account.modelBlocks.push(record)
            this._persist()
        }
        logger.warn(`Kimi 模型 ${modelKey} 对账号 ${accountId} 不可用（${reason}），已标记为需订阅`, 'KIMI')
    }

    /** 换 token / 重新启用账号后会员状态可能变化，清掉该账号的会员墙标记 */
    clearModelBlocks(accountId) {
        if (!accountId) return
        for (const key of [...this.modelBlocks.keys()]) {
            if (key.startsWith(`${accountId}::`)) this.modelBlocks.delete(key)
        }
        const account = this.accounts.find(item => item.id === accountId)
        if (account && Array.isArray(account.modelBlocks) && account.modelBlocks.length) {
            account.modelBlocks = []
            this._persist()
        }
    }

    /** 目录用：给定账号集合与模型，判断是否所有账号都被会员墙挡住 */
    getModelAvailability(accountIds, modelKey) {
        const ids = Array.isArray(accountIds) ? accountIds : []
        if (!ids.length || !modelKey) return { allBlocked: false, reason: '' }
        const blockedIds = ids.filter(id => this.isModelBlocked(id, modelKey))
        const first = blockedIds.length ? this.modelBlocks.get(this._modelBlockKey(blockedIds[0], modelKey)) : null
        return { allBlocked: blockedIds.length === ids.length, reason: first?.reason || '' }
    }

    getHealthStats() {
        const now = Date.now()
        const enabled = this.accounts.filter(account => account.enabled !== false).length
        return { initialized: this.isInitialized, total: this.accounts.length, available: this.accounts.filter(a => a.enabled !== false && (!this.cooldowns.get(a.id) || this.cooldowns.get(a.id) <= now)).length, disabled: this.accounts.length - enabled, accounts: this.getPublicAccounts() }
    }
}

module.exports = new KimiAccountPool()
module.exports.KIMI_DATA_FILE = KIMI_DATA_FILE
module.exports.hashToken = hashToken

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { logger } = require('../../utils/logger')
const { writeJsonAtomicSync } = require('../../utils/json-store.js')

const MINIMAX_DATA_FILE = path.join(__dirname, '../../../data/minimax-accounts.json')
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
const pruneStatsHistory = history => {
    const cutoff = dailyKey(-HISTORY_RETENTION_DAYS)
    for (const key of Object.keys(history)) { if (key < cutoff) delete history[key] }
    return history
}

/** 账号绑定时从浏览器读到的运行时参数（参与签名，缺一项都可能被上游拒绝） */
const IDENTITY_KEYS = ['uuid', 'deviceId', 'userId', 'opTicket', 'screenWidth', 'screenHeight', 'deviceMemory', 'cpuCoreNum', 'browserLanguage', 'browserPlatform', 'agentId', 'baseUrl', 'region']

/**
 * MiniMax Agent 账号池。
 * 与 Qwen/z.ai/kimi 的账号数据、轮询状态完全隔离；token 永不通过 API 返回。
 * 每个账号一个会话串行发消息（上游会话不支持并发），多账号之间并行。
 */
class MinimaxAccountPool {
    constructor() {
        this.accounts = []
        this.cursor = 0
        this.inFlight = new Map()
        this.cooldowns = new Map()
        this.sessionChains = new Map() // accountId -> Promise，串行化同一账号的请求
        this.sessions = new Map()      // accountId -> sessionId（内存复用，不持久化）
        this.isInitialized = false
        this.loadFailure = null        // 账号文件读取/解析失败原因；非空时禁止写盘
        this._initPromise = this._initialize()
    }

    async _initialize() {
        try {
            this.accounts = await this._loadFromFile()
            const envToken = normalizeToken(process.env.MINIMAX_TOKEN)
            if (envToken && !this.accounts.some(account => account.tokenFingerprint === hashToken(envToken))) {
                this.accounts.push(this._buildAccount(envToken, {}))
            }
            this._normalizeAccounts()
            this._persist()
            this.isInitialized = true
            logger.success(`MiniMax 账号池初始化完成，共 ${this.accounts.length} 个账号`, 'MINIMAX')
        } catch (error) {
            this.isInitialized = false
            logger.error('MiniMax 账号池初始化失败', 'MINIMAX', '', error)
        }
    }

    async ready() { await this._initPromise; return this.isInitialized }

    _loadFromFile() {
        return new Promise(resolve => fs.readFile(MINIMAX_DATA_FILE, 'utf8', (error, content) => {
            // 文件不存在 = 首次启动，空池属正常状态，照常允许写盘
            if (error) {
                if (error.code !== 'ENOENT') {
                    this.loadFailure = `读取账号文件失败（${error.code || error.message}）`
                    logger.error(`MiniMax ${this.loadFailure}，本次运行不写盘以免覆盖原文件`, 'MINIMAX')
                }
                return resolve([])
            }
            try {
                const parsed = JSON.parse(content)
                resolve(Array.isArray(parsed.accounts) ? parsed.accounts : [])
            } catch (parseError) {
                // 解析失败：先把坏文件改名留证，再锁死写盘。
                // 否则 _initialize 末尾的 _persist() 会拿空池覆盖掉可能还能抢救的文件。
                const backup = `${MINIMAX_DATA_FILE}.corrupt-${Date.now()}`
                try {
                    fs.renameSync(MINIMAX_DATA_FILE, backup)
                    this.loadFailure = `账号文件解析失败，原文件已保留为 ${path.basename(backup)}`
                } catch (renameError) {
                    this.loadFailure = `账号文件解析失败且改名失败（${renameError.message}）`
                }
                logger.error(`MiniMax ${this.loadFailure}: ${parseError.message}；已禁止写盘，请修复或删除坏文件后重启`, 'MINIMAX')
                resolve([])
            }
        }))
    }

    _normalizeAccounts() {
        const seen = new Set()
        this.accounts = this.accounts.filter(account => account && account.token).map(account => {
            const token = normalizeToken(account.token)
            const fingerprint = hashToken(token)
            if (seen.has(fingerprint)) return null
            seen.add(fingerprint)
            const normalized = {
                id: account.id || `minimax-${fingerprint}`,
                email: account.email || '',
                display_name: account.display_name || `MiniMax ${fingerprint.slice(0, 6)}`,
                token,
                tokenFingerprint: fingerprint,
                enabled: account.enabled !== false,
                stats: account.stats && typeof account.stats === 'object' ? account.stats : createStats(),
                statsHistory: account.statsHistory && typeof account.statsHistory === 'object' ? pruneStatsHistory(account.statsHistory) : {},
                createdAt: account.createdAt || Date.now(),
                updatedAt: account.updatedAt || Date.now()
            }
            for (const key of IDENTITY_KEYS) {
                if (account[key] !== undefined && account[key] !== null && account[key] !== '') normalized[key] = account[key]
            }
            if (account.profileDir) normalized.profileDir = String(account.profileDir)
            if (account.checkin && typeof account.checkin === 'object') normalized.checkin = account.checkin
            return normalized
        }).filter(Boolean)
        this.cursor = this.accounts.length ? this.cursor % this.accounts.length : 0
    }

    _buildAccount(token, identity = {}) {
        token = normalizeToken(token)
        const fingerprint = hashToken(token)
        const account = {
            id: identity.id || `minimax-${fingerprint}`,
            email: identity.email || '',
            display_name: identity.displayName || `MiniMax ${fingerprint.slice(0, 6)}`,
            token,
            tokenFingerprint: fingerprint,
            enabled: true,
            stats: createStats(),
            statsHistory: {},
            createdAt: Date.now(),
            updatedAt: Date.now()
        }
        for (const key of IDENTITY_KEYS) {
            if (identity[key] !== undefined && identity[key] !== null && identity[key] !== '') account[key] = identity[key]
        }
        return account
    }

    _persist() {
        if (this.loadFailure) {
            logger.warn(`MiniMax 跳过写盘（${this.loadFailure}），避免用空池覆盖原文件`, 'MINIMAX')
            return
        }
        try {
            fs.mkdirSync(path.dirname(MINIMAX_DATA_FILE), { recursive: true })
            const payload = {
                version: 1,
                accounts: this.accounts.map(account => {
                    const record = {
                        id: account.id, email: account.email, display_name: account.display_name,
                        token: account.token, enabled: account.enabled !== false,
                        tokenFingerprint: account.tokenFingerprint,
                        stats: account.stats || createStats(), statsHistory: account.statsHistory || {},
                        createdAt: account.createdAt, updatedAt: account.updatedAt
                    }
                    for (const key of IDENTITY_KEYS) {
                        if (account[key] !== undefined && account[key] !== '') record[key] = account[key]
                    }
                    if (account.profileDir) record.profileDir = account.profileDir
                    if (account.checkin) record.checkin = account.checkin
                    return record
                })
            }
            writeJsonAtomicSync(MINIMAX_DATA_FILE, payload, { mode: 0o600 })
        } catch (error) { logger.error(`MiniMax 账号持久化失败: ${error.message}`, 'MINIMAX') }
    }

    _publicAccount(account) {
        const key = account.id
        const usage = account.usage || {}
        return {
            id: account.id, email: account.email || null, display_name: account.display_name,
            enabled: account.enabled !== false, token: TOKEN_MASK,
            hasToken: Boolean(account.token), agentId: account.agentId || null,
            hasWebProfile: Boolean(account.profileDir),
            checkin: account.checkin || null,
            createdAt: account.createdAt, updatedAt: account.updatedAt, stats: account.stats || createStats(),
            usage: { ...usage, inFlight: this.inFlight.get(key) || 0, cooldownEndsAt: this.cooldowns.get(key) || null }
        }
    }

    getAllAccounts() { return this.accounts }
    getPublicAccounts() { return this.accounts.map(account => this._publicAccount(account)) }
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

    /** 同一账号的上游会话串行执行，避免 409 会话忙 */
    serialize(account, task) {
        const previous = this.sessionChains.get(account.id) || Promise.resolve()
        const run = previous.catch(() => {}).then(task)
        this.sessionChains.set(account.id, run.catch(() => {}))
        return run
    }

    getSessionId(account) { return this.sessions.get(account.id) || null }
    setSessionId(account, sessionId) { if (sessionId) this.sessions.set(account.id, sessionId) }
    dropSession(account) { this.sessions.delete(account.id) }

    addAccount(token, identity = {}) {
        token = normalizeToken(token)
        if (token.length < 20) return { ok: false, error: 'MiniMax token 格式过短' }
        const fingerprint = hashToken(token)
        // 指纹自动生成（与现役实现一致）：uuid 横杠式；device_id 必须纯数字 8 位，
        // 非数字 device_id 会让消息端点报不带字段名的 400 UNEXPECTED_ERROR
        const generated = {
            uuid: identity.uuid || crypto.randomUUID(),
            deviceId: identity.deviceId || String(Math.floor(1e7 + Math.random() * 9e7)),
            screenWidth: Number(identity.screenWidth) || 1920,
            screenHeight: Number(identity.screenHeight) || 1080,
            deviceMemory: Number(identity.deviceMemory) || 16,
            cpuCoreNum: Number(identity.cpuCoreNum) || 8,
            browserLanguage: identity.browserLanguage || 'zh-CN',
            browserPlatform: identity.browserPlatform || 'Win32'
        }
        const applyIdentity = target => {
            for (const key of IDENTITY_KEYS) {
                // identity 优先，generated 只补缺省
                const value = identity[key] !== undefined && identity[key] !== null && identity[key] !== ''
                    ? identity[key]
                    : generated[key]
                if (value !== undefined && value !== null && value !== '') target[key] = value
            }
        }
        const existing = this.accounts.find(account => account.tokenFingerprint === fingerprint)
        if (existing) {
            existing.token = token; existing.tokenFingerprint = fingerprint
            if (identity.email) existing.email = identity.email
            if (identity.displayName) existing.display_name = identity.displayName
            applyIdentity(existing)
            existing.enabled = true; existing.updatedAt = Date.now(); this._persist()
            return { ok: true, updated: true, account: this._publicAccount(existing) }
        }
        const account = this._buildAccount(token, identity)
        applyIdentity(account)
        this.accounts.push(account); this._persist()
        logger.success(`MiniMax 账号已加入账号池: ${account.display_name}`, 'MINIMAX')
        return { ok: true, updated: false, account: this._publicAccount(account) }
    }

    /** 准备序列后回写身份信息（realUserID/agentId/邮箱/显示名） */
    patchIdentity(id, updates = {}) {
        const account = this.accounts.find(item => item.id === id)
        if (!account) return
        for (const [key, value] of Object.entries(updates)) {
            if (value === undefined || value === null || value === '') continue
            account[key] = value
        }
        account.updatedAt = Date.now()
        this._persist()
    }

    /** 回写签到结果（lastDate/lastPoints/lastResult） */
    patchCheckin(id, info = {}) {
        const account = this.accounts.find(item => item.id === id)
        if (!account) return
        account.checkin = { ...(account.checkin || {}), ...info, lastAt: Date.now() }
        account.updatedAt = Date.now()
        this._persist()
    }

    removeAccount(id) {
        const index = this.accounts.findIndex(account => account.id === id)
        if (index === -1) return { ok: false, error: 'MiniMax 账号不存在' }
        const [removed] = this.accounts.splice(index, 1)
        this.inFlight.delete(removed.id); this.cooldowns.delete(removed.id)
        this.sessions.delete(removed.id); this.sessionChains.delete(removed.id)
        this._persist()
        return { ok: true, removedProfileDir: removed.profileDir || '' }
    }

    setEnabled(id, enabled) {
        const account = this.accounts.find(item => item.id === id)
        if (!account) return { ok: false, error: 'MiniMax 账号不存在' }
        account.enabled = Boolean(enabled); account.updatedAt = Date.now(); this._persist()
        return { ok: true }
    }

    accumulateStats(id, delta = {}) {
        const account = this.accounts.find(item => item.id === id)
        if (!account) return
        const input = Number(delta.input) || 0
        const output = Number(delta.output) || 0
        account.stats = account.stats || createStats(); account.stats.chat = account.stats.chat || { input: 0, output: 0 }
        account.stats.chat.input += input; account.stats.chat.output += output; account.updatedAt = Date.now()
        account.statsHistory = account.statsHistory || {}
        const key = dailyKey()
        const bucket = account.statsHistory[key] = account.statsHistory[key] || { chat: { input: 0, output: 0 } }
        bucket.chat = bucket.chat || { input: 0, output: 0 }
        bucket.chat.input += input; bucket.chat.output += output
        pruneStatsHistory(account.statsHistory)
        this._persist()
    }

    markCooldown(account, ms = 30_000) { if (account) this.cooldowns.set(account.id, Date.now() + Math.max(ms, 0)) }

    /** 清除账号冷却标记（手动恢复用） */
    clearCooldown(id) {
        const account = this.accounts.find(item => item.id === id)
        if (!account) return { ok: false, error: 'MiniMax 账号不存在' }
        this.cooldowns.delete(account.id)
        return { ok: true }
    }

    getHealthStats() {
        const now = Date.now()
        const enabled = this.accounts.filter(account => account.enabled !== false).length
        return { initialized: this.isInitialized, total: this.accounts.length, available: this.accounts.filter(a => a.enabled !== false && (!this.cooldowns.get(a.id) || this.cooldowns.get(a.id) <= now)).length, disabled: this.accounts.length - enabled, accounts: this.getPublicAccounts() }
    }

    /** 统计页伪账号视图：minimax:<名称>，history 深拷贝 */
    getDailyHistoryAccounts() {
        return this.accounts.map(account => {
            const history = {}
            const src = account.statsHistory || {}
            for (const key of Object.keys(src)) {
                const chat = src[key]?.chat || {}
                history[key] = { chat: { input: Number(chat.input) || 0, output: Number(chat.output) || 0 } }
            }
            return { email: `minimax:${account.display_name || account.id}`, history }
        })
    }
}

module.exports = new MinimaxAccountPool()
module.exports.MINIMAX_DATA_FILE = MINIMAX_DATA_FILE
module.exports.hashToken = hashToken
module.exports.IDENTITY_KEYS = IDENTITY_KEYS

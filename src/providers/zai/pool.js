const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const AccountRotator = require('../../utils/account-rotator')
const { logger } = require('../../utils/logger')
const { writeJsonAtomicSync } = require('../../utils/json-store.js')
const { decodeZaiJwt } = require('./protocol.js')

/**
 * z.ai 独立账号池
 * 与 qwen 池完全隔离（凭据类型/刷新逻辑/故障域不同），但轮换、冷却、
 * 错误分类直接复用 AccountRotator。
 *
 * 账号来源：dashboard 手动导入 JWT 或浏览器绑定。
 * 存储：data/zai-accounts.json（独立文件，不与 qwen data.json 混存）；
 *       另支持 ZAI_ACCOUNTS 环境变量（逗号分隔 JWT，只读追加）。
 * 账号唯一键：email 字段（来自 JWT payload；游客 JWT 无 email 时用 zai-<hash>）。
 */

const ZAI_DATA_FILE = path.join(__dirname, '../../../data/zai-accounts.json')
const HISTORY_RETENTION_DAYS = 90
// 与 qwen / kimi / minimax 的日期 key 同格式（服务器本地时区），保证统计页区间对齐
const dailyKey = (offsetDays = 0) => {
    const d = new Date(); d.setDate(d.getDate() + offsetDays)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const pruneStatsHistory = history => {
    const cutoff = dailyKey(-HISTORY_RETENTION_DAYS)
    for (const key of Object.keys(history)) { if (key < cutoff) delete history[key] }
    return history
}

class ZaiAccountPool {
    constructor() {
        this.accounts = []
        this.rotator = new AccountRotator()
        this.isInitialized = false
        this._persistTimer = null
        this.loadFailure = null        // 账号文件读取/解析失败原因；非空时禁止写盘
        this._initPromise = this._initialize()
    }

    async _initialize() {
        try {
            this.accounts = await this._loadFromFile()
            const envAccounts = this._loadFromEnv()
            const known = new Set(this.accounts.map(acc => acc.email))
            for (const acc of envAccounts) {
                if (!known.has(acc.email)) this.accounts.push(acc)
            }
            this._validateAndPrune()
            this.rotator.setAccounts(this.accounts)
            this.isInitialized = true
            logger.success(`z.ai 账号池初始化完成，共 ${this.accounts.length} 个账号`, 'ZAI')
        } catch (error) {
            this.isInitialized = false
            logger.error('z.ai 账号池初始化失败', 'ZAI', '', error)
        }
    }

    async ready() {
        if (this._initPromise) await this._initPromise
        return this.isInitialized
    }

    _loadFromFile() {
        return new Promise(resolve => {
            fs.readFile(ZAI_DATA_FILE, 'utf-8', (err, content) => {
                // 文件不存在 = 首次启动，空池属正常状态，照常允许写盘
                if (err) {
                    if (err.code !== 'ENOENT') {
                        this.loadFailure = `读取账号文件失败（${err.code || err.message}）`
                        logger.error(`z.ai ${this.loadFailure}，本次运行不写盘以免覆盖原文件`, 'ZAI')
                    }
                    return resolve([])
                }
                try {
                    const data = JSON.parse(content)
                    resolve(Array.isArray(data.accounts) ? data.accounts : [])
                } catch (parseError) {
                    // 解析失败：先把坏文件改名留证，再锁死写盘，
                    // 避免初始化末尾的 _persist() 用空池覆盖掉可能还能抢救的文件
                    const backup = `${ZAI_DATA_FILE}.corrupt-${Date.now()}`
                    try {
                        fs.renameSync(ZAI_DATA_FILE, backup)
                        this.loadFailure = `账号文件解析失败，原文件已保留为 ${path.basename(backup)}`
                    } catch (renameError) {
                        this.loadFailure = `账号文件解析失败且改名失败（${renameError.message}）`
                    }
                    logger.error(`z.ai ${this.loadFailure}: ${parseError.message}；已禁止写盘，请修复或删除坏文件后重启`, 'ZAI')
                    resolve([])
                }
            })
        })
    }

    _loadFromEnv() {
        const raw = process.env.ZAI_ACCOUNTS
        if (!raw) return []
        return raw.split(',')
            .map(token => String(token).trim())
            .filter(Boolean)
            .map(token => this._buildAccountFromToken(token, 'env'))
            .filter(Boolean)
    }

    /** 由 JWT 构造账号对象；解析失败返回 null */
    _buildAccountFromToken(token, source, metadata = {}) {
        const decoded = decodeZaiJwt(token)
        const email = decoded?.email
            || `zai-${crypto.createHash('sha256').update(token).digest('hex').slice(0, 12)}`
        return {
            email,
            display_name: decoded?.email ? decoded.email.split('@')[0] : email,
            token,
            userId: decoded?.userId || '',
            expires: decoded?.exp || null,
            cookie: metadata.cookie || '',
            browser_profile_dir: metadata.browserProfileDir || '',
            source,
            enabled: true,
            stats: { chat: { input: 0, output: 0 } },
            statsHistory: {},
            createdAt: Date.now()
        }
    }

    /** 剔除结构无效的账号（无 token），不校验远端有效性 */
    _validateAndPrune() {
        this.accounts = this.accounts.filter(acc => acc && acc.token && acc.email)
        if (this.accounts.some(acc => !acc.stats)) {
            this.accounts.forEach(acc => {
                if (!acc.stats || typeof acc.stats !== 'object') acc.stats = { chat: { input: 0, output: 0 } }
            })
        }
    }

    _persist() {
        if (this.loadFailure) {
            logger.warn(`z.ai 跳过写盘（${this.loadFailure}），避免用空池覆盖原文件`, 'ZAI')
            return
        }
        try {
            const payload = {
                accounts: this.accounts.map(acc => ({
                    email: acc.email,
                    display_name: acc.display_name,
                    token: acc.token,
                    userId: acc.userId,
                    expires: acc.expires,
                    cookie: acc.cookie || '',
                    browser_profile_dir: acc.browser_profile_dir || '',
                    enabled: acc.enabled !== false,
                    stats: acc.stats,
                    statsHistory: acc.statsHistory || {},
                    createdAt: acc.createdAt
                }))
            }
            // 原子写：原来用异步 writeFile 且无写队列，并发时旧快照可能后落地覆盖新数据
            writeJsonAtomicSync(ZAI_DATA_FILE, payload, { mode: 0o600 })
        } catch (error) {
            logger.error(`z.ai 账号持久化失败: ${error.message}`, 'ZAI')
        }
    }

    getAllAccounts() {
        return this.accounts
    }

    getAccount() {
        if (!this.isInitialized) return null
        if (this.accounts.length === 0) {
            logger.error('z.ai 账号池为空，请先在管理面板导入账号', 'ZAI')
            return null
        }
        return this.rotator.getNextAccount()
    }

    addAccount(token, displayName, identity = null) {
        const trimmed = String(token || '').trim()
        if (!trimmed || !decodeZaiJwt(trimmed)) {
            return { ok: false, error: '无效的 z.ai JWT（无法解析）' }
        }
        const account = this._buildAccountFromToken(trimmed, 'manual', identity || {})
        if (identity?.email && String(identity.email).trim()) {
            account.email = String(identity.email).trim()
            account.display_name = account.email.split('@')[0]
        }
        if (identity?.userId && String(identity.userId).trim()) {
            account.userId = String(identity.userId).trim()
        }
        if (displayName && String(displayName).trim()) {
            account.display_name = String(displayName).trim()
        }
        if (this.accounts.some(acc => acc.email === account.email)) {
            return { ok: false, error: '该账号已存在' }
        }
        this.accounts.push(account)
        this.rotator.setAccounts(this.accounts)
        this._persist()
        logger.success(`z.ai 账号导入成功: ${account.email}`, 'ZAI')
        return { ok: true, account }
    }

    /** 手动替换账号 token（过期后从浏览器重新粘贴） */
    updateAccountToken(email, token, metadata = {}) {
        const trimmed = String(token || '').trim()
        const decoded = decodeZaiJwt(trimmed)
        if (!trimmed || !decoded) {
            return { ok: false, error: '无效的 z.ai JWT（无法解析）' }
        }
        const account = this.accounts.find(acc => acc.email === email)
        if (!account) return { ok: false, error: '账号不存在' }
        account.token = trimmed
        account.userId = decoded.userId || ''
        account.expires = decoded.exp || null
        if (metadata.cookie) account.cookie = metadata.cookie
        if (metadata.browserProfileDir) account.browser_profile_dir = metadata.browserProfileDir
        this.rotator.resetFailures(email)
        this.rotator.setAccounts(this.accounts)
        this._persist()
        logger.success(`z.ai 账号 token 已更新: ${email}`, 'ZAI')
        return { ok: true }
    }

    removeAccount(email) {
        const index = this.accounts.findIndex(acc => acc.email === email)
        if (index === -1) return { ok: false, error: '账号不存在' }
        this.accounts.splice(index, 1)
        this.rotator.setAccounts(this.accounts)
        this._persist()
        logger.success(`z.ai 账号已移除: ${email}`, 'ZAI')
        return { ok: true }
    }

    /** 启用 / 停用账号（停用后不参与轮询，凭据与统计保留） */
    setEnabled(email, enabled) {
        const account = this.accounts.find(acc => acc.email === email)
        if (!account) return { ok: false, error: '账号不存在' }
        account.enabled = enabled !== false
        this.rotator.setAccounts(this.accounts)
        this._persist()
        return { ok: true, enabled: account.enabled }
    }

    /** 清除账号冷却 / 风控标记（诊断与手动恢复用） */
    resetFailures(email) {
        const account = this.accounts.find(acc => acc.email === email)
        if (!account) return { ok: false, error: '账号不存在' }
        this.rotator.resetFailures(email)
        this.rotator.setAccounts(this.accounts)
        return { ok: true }
    }

    recordSuccess(email) { this.rotator.recordSuccess(email) }
    recordFailure(email, code, type) { this.rotator.recordFailure(email, code, type) }
    recordError(email, code, type) { this.rotator.recordError(email, code, type) }
    recordSecurityChallenge(email) { this.rotator.recordSecurityChallenge(email) }

    accumulateStats(email, delta) {
        const account = this.accounts.find(acc => acc.email === email)
        if (!account || !delta) return
        const input = Number(delta.input) || 0
        const output = Number(delta.output) || 0
        account.stats = account.stats || { chat: { input: 0, output: 0 } }
        account.stats.chat = account.stats.chat || { input: 0, output: 0 }
        account.stats.chat.input += input
        account.stats.chat.output += output
        // 每日历史：写入当天桶并滚动清理（统计页 /api/statsHistory 数据源）
        account.statsHistory = account.statsHistory || {}
        const key = dailyKey()
        const bucket = account.statsHistory[key] = account.statsHistory[key] || { chat: { input: 0, output: 0 } }
        bucket.chat = bucket.chat || { input: 0, output: 0 }
        bucket.chat.input += input
        bucket.chat.output += output
        pruneStatsHistory(account.statsHistory)
        if (this._persistTimer) clearTimeout(this._persistTimer)
        this._persistTimer = setTimeout(() => this._persist(), 5000)
    }

    /** 统计页伪账号视图：zai:<名称>，history 深拷贝 */
    getDailyHistoryAccounts() {
        return this.accounts.map(account => {
            const history = {}
            const src = account.statsHistory || {}
            for (const key of Object.keys(src)) {
                const chat = src[key]?.chat || {}
                history[key] = { chat: { input: Number(chat.input) || 0, output: Number(chat.output) || 0 } }
            }
            return { email: `zai:${account.display_name || account.email}`, history }
        })
    }

    getHealthStats() {
        const rotation = this.rotator.getStats()
        return {
            initialized: this.isInitialized,
            total: rotation.total,
            available: rotation.available,
            inCooldown: rotation.inCooldown,
            accounts: this.accounts.map(acc => {
                const usage = rotation.usageStats[acc.email] || {}
                return {
                    email: acc.email,
                    displayName: acc.display_name,
                    enabled: acc.enabled !== false,
                    expires: acc.expires,
                    stats: acc.stats || { chat: { input: 0, output: 0 } },
                    status: {
                        available: usage.available !== false,
                        lastErrorAt: usage.lastErrorAt || null,
                        lastErrorCode: usage.lastErrorCode || null,
                        lastErrorType: usage.lastErrorType || null,
                        cooldownEndsAt: usage.cooldownEndsAt || null
                    }
                }
            })
        }
    }
}

module.exports = new ZaiAccountPool()

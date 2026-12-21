const { getLatestModels } = require('../models/models-map.js')
const { buildDetectedModelList } = require('../utils/model-list.js')
const { getKimiModels } = require('../providers/kimi/models.js')
const { getMinimaxModels } = require('../providers/minimax/models.js')
const { getZaiModels } = require('../providers/zai/models.js')
const { getMioraModels } = require('../providers/miora/models.js')
const { isZaiModel } = require('../providers/zai/models.js')
const { isKimiModel } = require('../providers/kimi/controller.js')
const { isMinimaxModel } = require('../providers/minimax/controller.js')
const { isMioraModel } = require('../providers/miora/models.js')
const accountManager = require('../utils/account.js')
const kimiPool = require('../providers/kimi/pool.js')
const minimaxPool = require('../providers/minimax/pool.js')
const zaiPool = require('../providers/zai/pool.js')
const { loadAuthState } = require('../providers/miora/auth-state.js')
const config = require('../config/index.js')

/**
 * 模型列表策略：
 * - 通道的账号凭证全部失效时，该通道的模型**不再出现在** /v1/models 与 /models 里
 *   （过去只打 available=false，客户端仍会重试死通道）。
 * - 诊断入口：/models?include_unavailable=1 返回全量条目 + hidden[]（被隐藏的通道与原因）。
 * - 单模型级标记（如 Kimi 会员墙）保持不变，仍通过 available / unavailable_reason 表达。
 * - 凭证有效性只做本地解析（JWT exp / expires 时间戳），不发任何上游请求、不触发风控。
 */
const CHANNEL_UNAVAILABLE_REASON = {
    qwen: 'Qwen 通道暂无可用账号',
    kimi: 'Kimi 通道暂无可用账号',
    minimax: 'MiniMax 通道暂无可用账号',
    zai: 'z.ai 通道暂无可用账号或登录态已失效，请重新绑定',
    miora: 'miora 登录态已过期，请在账号管理页重新绑定'
}

/* ------------------------------------------------------------------
   凭证有效性：零网络请求
------------------------------------------------------------------ */

/** 从 JWT 里取 exp（秒）；非 JWT 或 payload 不含 exp 时返回 null */
const decodeJwtExp = token => {
    if (typeof token !== 'string' || token.split('.').length !== 3) return null
    try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
        const exp = Number(payload?.exp)
        return Number.isFinite(exp) && exp > 0 ? exp : null
    } catch (_) {
        return null
    }
}

/** 收集账号对象里所有能判断过期时刻的信号（JWT exp、expires / accessTokenExpires） */
const expirySignals = account => {
    const signals = []
    for (const [key, value] of Object.entries(account || {})) {
        if (typeof value === 'string') {
            const exp = decodeJwtExp(value)
            if (exp !== null) signals.push({ key, at: exp })
        } else if (typeof value === 'number' && /(expire|expires)/i.test(key) && value > 1_000_000_000) {
            signals.push({ key, at: value > 1e12 ? value / 1000 : value })
        }
    }
    return signals
}

/** qwen 账号是否可由 keeper 自愈（有绑定 profile 且未标记结构性失效；判据与 account.js 的 hasBindingProfile 一致）。
 * 仅对 qwen 通道调用——MiniMax 等通道的账号可能复用同一邮箱，不能因 qwen 的 profile 而误判可用。 */
const canSelfHealViaKeeper = account => {
    if (account?.credentialsUnavailable) return false
    try {
        const { profileDirFor } = require('../providers/qwen/auth')
        return Boolean(account?.email) && require('fs').existsSync(profileDirFor(account.email))
    } catch (_) { return false }
}

/**
 * 单个账号此刻是否可用。
 * 没有任何过期信号（例如 z.ai 的 JWT 不带 exp）时按 unknown 保守视为可用，
 * 由诊断入口标注「未经上游验证」，避免误隐藏。
 * @param {{qwenSelfHeal?: boolean}} [opts] 仅 qwen 通道传 true：允许按绑定 profile 自愈判活。
 */
const credentialState = (account, opts = {}) => {
    const hasCredential = Object.entries(account || {}).some(([key, value]) =>
        /(token|cookie|jwt|auth|credential)/i.test(key) && Boolean(value))
    if (!hasCredential) return { ok: false, unknown: false, reason: '无凭证' }

    const signals = expirySignals(account)
    if (!signals.length) {
        return { ok: true, unknown: true, reason: '凭证存在但无过期时间，未经上游验证' }
    }
    const now = Date.now() / 1000
    if (signals.some(signal => signal.at > now + 60)) {
        return { ok: true, unknown: false, reason: '凭证有效' }
    }
    // qwen 绑定账号：上游密码登录被 WAF 拦死后，账号令牌只能存 15 分钟页面短令牌，
    // 过期 ≠ 死——keeper 会用绑定 profile 的登录态自动续期。不判死，按 unknown
    // 标注保持模型可见；无绑定 profile（keeper 供不了凭据）仍判死。
    if (opts.qwenSelfHeal && canSelfHealViaKeeper(account)) {
        return { ok: true, unknown: true, reason: '短令牌已过期，由 keeper 自动续期（未经上游验证）' }
    }
    return { ok: false, unknown: false, reason: '全部凭证已过期' }
}

const accountsOf = pool => {
    try { return Array.isArray(pool?.accounts) ? pool.accounts : [] } catch (_) { return [] }
}

/** miora 的 local_storage 里 authToken 是 JWT，可直接本地判过期 */
const mioraAccounts = () => {
    try {
        const state = loadAuthState()
        const storage = state?.local_storage || {}
        return Object.values(storage).filter(value => value && typeof value === 'object')
    } catch (_) {
        return []
    }
}

const summarize = (accounts, opts) => {
    const list = Array.isArray(accounts) ? accounts : []
    const states = list.map(account => credentialState(account, opts))
    const available = states.filter(item => item.ok).length
    return {
        available,
        total: list.length,
        unknown: states.some(item => item.unknown),
        reason: available ? '' : (states[0]?.reason || '暂无可用账号')
    }
}

const collectChannelHealth = () => ({
    qwen: summarize(accountManager.accountTokens, { qwenSelfHeal: true }),
    kimi: summarize(accountsOf(kimiPool)),
    minimax: summarize(accountsOf(minimaxPool)),
    zai: summarize(accountsOf(zaiPool)),
    miora: summarize(mioraAccounts())
})

const channelOfModel = model => {
    const id = String(model?.id || '')
    // 别名：以第一个候选的通道作为展示/可用性通道
    const targets = config.modelAliases?.[id]
    if (Array.isArray(targets) && targets.length) return channelOfModel({ id: targets[0] })
    if (isZaiModel(id)) return 'zai'
    if (isKimiModel(id)) return 'kimi'
    if (isMinimaxModel(id)) return 'minimax'
    if (isMioraModel(id)) return 'miora'
    return 'qwen'
}

/** 把配置里的模型别名作为虚拟模型追加到目录 */
const aliasModels = () => Object.entries(config.modelAliases || {}).map(([alias, targets]) => ({
    id: alias,
    name: alias,
    upstream_id: alias,
    display_name: `${alias} (alias)`,
    object: 'model',
    created: 0,
    owned_by: 'alias',
    _aliasTargets: Array.isArray(targets) ? targets : []
}))

/** 单模型级标记维持原语义（模型自带 available 时优先）；别名看任一候选是否可用 */
const annotateAvailability = (models, health) => models.map(model => {
    const targets = model._aliasTargets
    const channel = channelOfModel(model)
    const channelAvailable = targets?.length
        ? targets.some(target => (health[channelOfModel({ id: target })]?.available || 0) > 0)
        : (health[channel]?.available || 0) > 0
    const available = model.available !== undefined ? Boolean(model.available) : channelAvailable
    return {
        ...model,
        available,
        unavailable_reason: available
            ? null
            : (model.unavailable_reason || (targets?.length ? '别名候选均不可用' : (CHANNEL_UNAVAILABLE_REASON[channel] || null)))
    }
})

/** 被隐藏的通道聚合，供 include_unavailable=1 排障 */
const buildHidden = (all, health) => {
    const groups = new Map()
    for (const model of all) {
        const channel = channelOfModel(model)
        const state = health[channel] || { available: 0, total: 0 }
        if ((state.available || 0) > 0) continue
        if (!groups.has(channel)) {
            groups.set(channel, {
                channel,
                reason: CHANNEL_UNAVAILABLE_REASON[channel] || '通道暂无可用账号',
                detail: state.reason || '',
                total_accounts: state.total || 0,
                available_accounts: 0,
                unverified: Boolean(state.unknown),
                models: []
            })
        }
        groups.get(channel).models.push(model.id)
    }
    return [...groups.values()]
}

// 合并结果整体缓存（stale-while-revalidate）：
// 任一来源冷启动可能很慢（z.ai 首拉曾达 2 分钟），绝不让 /v1/models 的调用方跟着等。
const FRESH_TTL_MS = 60_000
const SOURCE_TIMEOUT_MS = 10_000
let cache = { data: null, at: 0, refreshing: null }

const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise(resolve => setTimeout(() => resolve([]), ms))
])

const fetchMerged = async () => {
    // qwen / Kimi / MiniMax / z.ai / miora 模型合并展示；任一来源失败或超时都不影响其他来源
    const [qwenModels, kimiModels, minimaxModels, zaiModels, mioraModels] = await Promise.all([
        withTimeout(getLatestModels().catch(() => []), SOURCE_TIMEOUT_MS),
        withTimeout(getKimiModels().catch(() => []), SOURCE_TIMEOUT_MS),
        withTimeout(getMinimaxModels().catch(() => []), SOURCE_TIMEOUT_MS),
        withTimeout(getZaiModels().catch(() => []), SOURCE_TIMEOUT_MS),
        withTimeout(getMioraModels().catch(() => []), SOURCE_TIMEOUT_MS)
    ])
    const merged = [...buildDetectedModelList(qwenModels), ...kimiModels, ...minimaxModels, ...zaiModels, ...mioraModels, ...aliasModels()]
    // 以 qwen 列表为准去重（qwen 侧出现同名模型时 z.ai 条目让位）
    const seen = new Set()
    const deduped = merged.filter(model => {
        const id = String(model?.id || '').toLowerCase()
        if (!id || seen.has(id)) return false
        seen.add(id)
        return true
    })

    const health = collectChannelHealth()
    const all = annotateAvailability(deduped, health)
    // 通道整体失效 -> 直接从对外列表剔除；单模型级 available=false 仍保留（交由调用方判断）
    const visible = all.filter(model => (health[channelOfModel(model)]?.available || 0) > 0)
    return { visible, all, hidden: buildHidden(all, health), health }
}

const refreshInBackground = () => {
    if (cache.refreshing) return cache.refreshing
    cache.refreshing = fetchMerged()
        .then(data => { cache = { data, at: Date.now(), refreshing: null } })
        .catch(() => { cache.refreshing = null })
    return cache.refreshing
}

const sendModels = (res, payload, includeAll) => {
    if (!payload) return res.json({ object: 'list', data: [] })
    const body = { object: 'list', data: includeAll ? payload.all : payload.visible }
    if (includeAll) {
        body.hidden = payload.hidden
        body.channels = payload.health
    }
    return res.json(body)
}

const handleGetModels = async (req, res) => {
    const includeAll = req.query?.include_unavailable === '1' || req.query?.include_unavailable === 'true'
    if (cache.data && Date.now() - cache.at < FRESH_TTL_MS) {
        return sendModels(res, cache.data, includeAll)
    }
    if (cache.data) {
        // 过期缓存先顶上，后台静默刷新
        refreshInBackground()
        return sendModels(res, cache.data, includeAll)
    }
    // 冷启动首拉：单来源 10s 兜底，最坏 ~10s 而不是跟着最慢的上游走
    await refreshInBackground()
    return sendModels(res, cache.data, includeAll)
}

module.exports = {
    handleGetModels,
    buildDetectedModelList
}

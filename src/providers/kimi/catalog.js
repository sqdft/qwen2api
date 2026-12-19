const pool = require('./pool.js')
const { BASE_URL, http, headers, getAccessToken } = require('./client.js')
const { logger } = require('../../utils/logger')

const AVAILABLE_MODELS_PATH = '/apiv2/kimi.gateway.config.v1.ConfigService/GetAvailableModels'
const CACHE_TTL_MS = 5 * 60 * 1000
const cache = new Map()
const pending = new Map()
const entryById = new Map()
const accountIdsByModel = new Map()
let unionCache = { expiresAt: 0, models: [] }

const asModelId = key => {
    const value = String(key || '').trim().toLowerCase()
    if (!value) return ''
    return value.startsWith('kimi-') ? value : `kimi-${value}`
}
const modelEntry = raw => {
    const key = String(raw.key || raw.modelId || raw.model_id || '').trim()
    const id = asModelId(key)
    if (!id) return null
    const scenario = String(raw.scenario || '')
    const displayName = String(raw.displayName || raw.display_name || key)
    return {
        id,
        object: 'model',
        created: 1790208000,
        owned_by: 'kimi',
        name: displayName,
        description: String(raw.description || ''),
        scenario,
        thinking: Boolean(raw.thinking),
        kimiPlusId: String(raw.kimiPlusId || raw.kimi_plus_id || ''),
        agentMode: String(raw.agentMode || raw.agent_mode || ''),
        key,
        raw
    }
}
const parseCatalog = data => {
    const rawModels = data?.availableModels || data?.available_models || []
    if (!Array.isArray(rawModels)) throw new Error('Kimi 可用模型响应格式异常')
    const models = rawModels.map(modelEntry).filter(Boolean)
    const byKey = new Map(models.map(model => [model.key.toLowerCase(), model]))
    const defaults = [data.defaultChatModel || data.default_chat_model, data.defaultAgentModel || data.default_agent_model]
        .filter(Boolean).map(value => String(value).toLowerCase())
    for (const model of models) {
        model.isDefault = defaults.some(value => value === model.key.toLowerCase() || value.startsWith(`${model.key.toLowerCase()}-`))
    }
    const defaultScenario = data.defaultScenario || data.default_scenario || {}
    const selectedDefault = defaults.map(value => [...byKey.values()].find(model => value === model.key.toLowerCase() || value.startsWith(`${model.key.toLowerCase()}-`))).find(Boolean)
        || models.find(model => model.scenario === defaultScenario.scenario)
    if (selectedDefault) selectedDefault.isDefault = true

    // 保留旧项目中 K2.5 的两种调用 ID，但仅当网页目录确实返回对应 Instant（聊天场景）配置时提供别名。
    // 注意：上游已把 Instant 的场景从 SCENARIO_K2D5 改为 SCENARIO_CHAT，条件不能写死旧场景名。
    const instant = models.find(model => model.scenario === 'SCENARIO_CHAT' && (/instant/i.test(model.name) || /^k2d/i.test(model.key)))
    if (instant) {
        instant.aliases = ['kimi-k2.5', 'kimi:k2.5']
    }
    return models
}
const invalidateUnion = () => { unionCache = { expiresAt: 0, models: [] }; entryById.clear(); accountIdsByModel.clear() }

async function fetchForAccount(account, force = false) {
    const cached = cache.get(account.id)
    if (!force && cached && cached.expiresAt > Date.now()) return cached.models
    if (!force && pending.has(account.id)) return pending.get(account.id)
    const task = (async () => {
        let token = await getAccessToken(account)
        let response = await http(`${BASE_URL}${AVAILABLE_MODELS_PATH}`, {
            method: 'POST',
            headers: { ...headers(token), Accept: 'application/json', 'Content-Type': 'application/json' },
            body: '{}'
        })
        if (response.status === 401) {
            token = await getAccessToken(account, true)
            response = await http(`${BASE_URL}${AVAILABLE_MODELS_PATH}`, {
                method: 'POST',
                headers: { ...headers(token), Accept: 'application/json', 'Content-Type': 'application/json' },
                body: '{}'
            })
        }
        if (!response.ok) {
            const error = new Error(`Kimi 模型目录查询失败: HTTP ${response.status}`)
            error.status = response.status
            throw error
        }
        const models = parseCatalog(await response.json())
        if (!models.length) throw new Error('Kimi 网页账号未返回可用模型')
        cache.set(account.id, { expiresAt: Date.now() + CACHE_TTL_MS, models })
        return models
    })()
    pending.set(account.id, task)
    try { return await task } finally { pending.delete(account.id) }
}

async function getKimiModelCatalog({ forceRefresh = false } = {}) {
    await pool.ready()
    const accounts = pool.getEnabledAccounts()
    if (!forceRefresh && unionCache.expiresAt > Date.now()) {
        const cachedIds = new Set(unionCache.accountIds)
        if (accounts.length === cachedIds.size && accounts.every(account => cachedIds.has(account.id))) return unionCache.models
    }
    invalidateUnion()
    const accountCatalogs = []
    // Sequential metadata reads are deliberate: avoid issuing a burst to Kimi for larger account pools.
    for (const account of accounts) {
        try { accountCatalogs.push({ accountId: account.id, models: await fetchForAccount(account, forceRefresh) }) }
        catch (error) { accountCatalogs.push({ accountId: account.id, models: [], error }); }
    }
    const merged = new Map()
    for (const { accountId, models } of accountCatalogs) {
        for (const model of models) {
            if (!merged.has(model.id)) merged.set(model.id, { ...model, accountIds: [] })
            const item = merged.get(model.id)
            if (!item.accountIds.includes(accountId)) item.accountIds.push(accountId)
            for (const alias of model.aliases || []) {
                if (!merged.has(alias)) merged.set(alias, { ...item, id: alias, name: `${model.name} (兼容别名)`, aliasOf: model.id })
                const aliasItem = merged.get(alias)
                if (!aliasItem.accountIds.includes(accountId)) aliasItem.accountIds.push(accountId)
            }
        }
    }
    const models = [...merged.values()].filter(model => !model.aliasOf)
    for (const model of models) {
        entryById.set(model.id.toLowerCase(), model)
        for (const alias of model.aliases || []) entryById.set(alias.toLowerCase(), model)
        accountIdsByModel.set(model.id.toLowerCase(), model.accountIds)
    }
    unionCache = { expiresAt: Date.now() + CACHE_TTL_MS, models, accountIds: accounts.map(account => account.id), accountErrors: accountCatalogs.filter(item => item.error).map(item => ({ accountId: item.accountId, message: item.error.message })) }
    return models
}

async function getKimiModels(options) {
    const models = await getKimiModelCatalog(options)
    const visible = []
    for (const model of models) {
        const { id, object, created, owned_by, name, description, scenario, thinking, isDefault, aliasOf, key, accountIds } = model
        // 会员墙模型（所有持有该模型的账号都被上游判定需订阅）从目录隐藏：
        // 调用方只看得到能用的模型，不会照着一个调不通的模型名白撞；
        // 请求路径不受影响——显式调用 kimi-k3 等仍会返回明确的会员墙说明。
        const availability = pool.getModelAvailability(accountIds, key)
        if (availability.allBlocked) {
            logger.info(`Kimi 模型 ${name || id} 对所有账号均需会员订阅，已从模型目录隐藏（${availability.reason}）`, 'KIMI')
            continue
        }
        visible.push({
            id, object, created, owned_by, name, description, scenario, thinking, isDefault,
            available: !availability.allBlocked,
            ...(aliasOf ? { alias_of: aliasOf } : {})
        })
    }
    return visible
}

async function getModelForRequest(modelId) {
    const requested = String(modelId || '').trim().toLowerCase()
    await getKimiModelCatalog()
    let model = entryById.get(requested)
    if (!model && requested.startsWith('kimi:')) model = entryById.get(`kimi-${requested.slice(5)}`)
    if (!model) return null
    return { ...model, accountIds: accountIdsByModel.get(model.id.toLowerCase()) || model.accountIds || [] }
}

module.exports = { getKimiModels, getKimiModelCatalog, getModelForRequest, CACHE_TTL_MS }

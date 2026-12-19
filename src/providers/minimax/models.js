const pool = require('./pool.js')
const { logger } = require('../../utils/logger')

// MiniMax Agent 的 Web API 没有模型选择器——上游按账号权限服务。
// 目录与请求映射全部**跟随上游**，上游加/撤模型网关自动跟上，不用改代码：
// - 目录：网页端公开配置接口 GET {BASE_URL}/minimax-cloud/api/v1/config
//   （不需要登录，5 分钟缓存）返回当前全部模型（model_id / 上下文 / thinking 策略 / effort 档位）；
// - 请求：resolveModel 按目录把网关 id 反解回上游 model_id（thinking 变体按 -thinking
//   后缀识别），context_window 自动取目录里的最大可选档，见 client.js 的 buildModelSelection。
// 目录彻底拉不到时回落 STATIC_MODELS 兜底；已下线的旧 preview ID 在 client.js 保留兼容别名。
const CONFIG_PATH = '/minimax-cloud/api/v1/config'
const CACHE_TTL_MS = 5 * 60 * 1000
const FETCH_TIMEOUT_MS = 10 * 1000
const CREATED = 1790208000

/**
 * 静态兜底映射：目录彻底拉不到时，网关 id -> 上游 model_id。
 * 旧 preview ID 已被官方下线，保留为兼容别名指向正式版，老配置不用改也能跑。
 */
const STATIC_UPSTREAM_BY_ID = {
    'minimax-m3': 'MiniMax-M3',
    'minimax-m3.1-flash': 'MiniMax-M3.1-Flash',
    'minimax-m3.1-flash-preview': 'MiniMax-M3.1-Flash'
}

/** 上游配置接口不可用时的兜底目录（保持老行为，避免整条通道不可见） */
const STATIC_MODELS = [
    {
        id: 'minimax-m3',
        object: 'model',
        created: CREATED,
        owned_by: 'minimax',
        name: 'MiniMax-M3',
        description: '上下文 400K｜thinking 可切换',
        thinking: false,
        isDefault: true,
        available: true
    },
    {
        id: 'minimax-m3-thinking',
        object: 'model',
        created: CREATED,
        owned_by: 'minimax',
        name: 'MiniMax-M3 Thinking',
        description: '上下文 400K｜深度思考',
        thinking: true,
        isDefault: false,
        available: true
    },
    {
        id: 'minimax-m3.1-flash',
        object: 'model',
        created: CREATED,
        owned_by: 'minimax',
        name: 'MiniMax-M3.1-Flash',
        description: '上下文 1M（默认）｜thinking 强制开启｜effort 6 档',
        thinking: false,
        isDefault: false,
        available: true
    },
    {
        id: 'minimax-m3.1-flash-thinking',
        object: 'model',
        created: CREATED,
        owned_by: 'minimax',
        name: 'MiniMax-M3.1-Flash Thinking',
        description: '上下文 1M（默认）｜深度思考',
        thinking: true,
        isDefault: false,
        available: true
    }
]

let cache = { expiresAt: 0, models: [], fetchedAt: 0 }
let inflight = null

/** 上游 model_id -> 网关模型 id：MiniMax-M3.1-Flash -> minimax-m3.1-flash */
const toGatewayId = modelId => {
    const raw = String(modelId || '').trim()
    if (!raw) return ''
    const slug = raw
        .replace(/^minimax[-_ ]?/i, '')
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, '-')
        .replace(/^-+|-+$/g, '')
    return slug ? `minimax-${slug}` : ''
}

/** 512000 -> 512K；1000000 -> 1M */
const formatContext = value => {
    const num = Number(value) || 0
    if (!num) return ''
    if (num >= 1000000) return `${Math.round(num / 100000) / 10}M`
    return `${Math.round(num / 1000)}K`
}

const describeUpstream = raw => {
    const parts = []
    const base = Number(raw.context_limit) || 0
    const options = Array.isArray(raw.context_window_options)
        ? raw.context_window_options.filter(value => Number(value) > base)
        : []
    // 网关自动取最大可选档（见 resolveModel），描述与实际默认行为保持一致
    if (options.length) parts.push(`上下文 ${formatContext(Math.max(...options))}（默认）`)
    else if (base) parts.push(`上下文 ${formatContext(base)}`)
    const thinkingMode = raw.thinking_config?.mode
    if (thinkingMode === 'forced_on') parts.push('thinking 强制开启')
    else if (thinkingMode === 'switchable') parts.push('thinking 可切换')
    const effortCount = Array.isArray(raw.effort_options) ? raw.effort_options.length : 0
    if (effortCount > 1) parts.push(`effort ${effortCount} 档`)
    return parts.join('｜') || '上游模型目录'
}

/** 把上游一条模型展开成网关条目（thinking 变体单独一条）；上游模型全部自动适配请求 */
const toGatewayEntries = raw => {
    const id = toGatewayId(raw.model_id || raw.modelId)
    if (!id) return []
    const variants = Array.isArray(raw.supported_variants) ? raw.supported_variants : ['']
    const supportsThinking = variants.includes('thinking')
    const base = {
        object: 'model',
        created: CREATED,
        owned_by: 'minimax',
        name: String(raw.display_name || raw.model_id || id),
        description: describeUpstream(raw),
        contextLimit: Number(raw.context_limit) || 0,
        contextWindowOptions: Array.isArray(raw.context_window_options)
            ? raw.context_window_options.map(Number).filter(Boolean)
            : [],
        effortOptions: Array.isArray(raw.effort_options) ? raw.effort_options : [],
        thinkingMode: String(raw.thinking_config?.mode || ''),
        upstreamModelId: String(raw.model_id || '')
    }
    const entries = [{
        ...base,
        id,
        thinking: false,
        isDefault: false,
        available: true
    }]
    if (supportsThinking) {
        const thinkingId = `${id}-thinking`
        entries.push({
            ...base,
            id: thinkingId,
            name: `${base.name} Thinking`,
            description: `${base.description}｜深度思考`,
            thinking: true,
            isDefault: false,
            available: true
        })
    }
    return entries
}

const buildConfigQuery = account => {
    const isGlobal = (account?.region || 'global') === 'global'
    const lang = isGlobal ? 'en' : 'zh'
    const pairs = [
        ['device_platform', 'web'],
        ['biz_id', '3'],
        ['app_id', '3001'],
        ['version_code', '22201'],
        ['unix', String(Date.now())],
        ['timezone_offset', String(-new Date().getTimezoneOffset() * 60)],
        ['sys_language', lang],
        ['lang', lang],
        ['device_id', account?.deviceId || ''],
        ['os_name', 'Windows'],
        ['browser_name', 'Chrome'],
        ['device_memory', String(Number(account?.deviceMemory) || 16)],
        ['cpu_core_num', String(Number(account?.cpuCoreNum) || 8)],
        ['browser_language', account?.browserLanguage || (isGlobal ? 'en-US' : 'zh-CN')],
        ['browser_platform', account?.browserPlatform || 'Win32'],
        ['user_id', '0'],
        ['screen_width', String(Number(account?.screenWidth) || 1920)],
        ['screen_height', String(Number(account?.screenHeight) || 1080)],
        ['client', 'web'],
        ['region', isGlobal ? 'global' : 'cn']
    ]
    return pairs.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&')
}

/**
 * 请求一次上游配置接口；当前 region 拿不到时换 cn 再试一次。
 *
 * 这里**必须直连**，不能用 client.js 的 doFetch：后者会套系统代理（Clash），
 * 代理出口会被该接口判 HTTP 400。2026-10-18 实测：直连 200，走代理 400。
 * 直连失败时才回落到 doFetch，保证在必须走代理的网络里也能取到目录。
 */
const requestUpstream = async account => {
    const { doFetch, BASE_URL } = require('./client.js')
    const primary = (account?.region || 'global') === 'global' ? 'global' : 'cn'
    for (const region of new Set([primary, 'cn'])) {
        const url = `${BASE_URL}${CONFIG_PATH}?${buildConfigQuery({ ...account, region })}`
        for (const fetcher of [url => fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }), doFetch]) {
            try {
                const response = await fetcher(url)
                if (!response.ok) {
                    logger.warn(`MiniMax 模型目录接口返回 HTTP ${response.status}（region=${region}）`, 'MINIMAX')
                    continue
                }
                const payload = await response.json()
                const models = Array.isArray(payload?.models) ? payload.models : []
                if (models.length) return models
            } catch (error) {
                logger.warn(`MiniMax 模型目录拉取失败（region=${region}）: ${error.message}`, 'MINIMAX')
            }
        }
    }
    return []
}

/**
 * 取上游模型目录（5 分钟缓存，失败时回落到上一次结果）。
 * 并发调用共享同一次请求，避免面板刷新时打爆上游。
 */
const fetchUpstreamModels = async () => {
    if (cache.models.length && cache.expiresAt > Date.now()) return cache.models
    if (inflight) return inflight
    inflight = (async () => {
        // 必须先 ready：账号身份（deviceId 等）加载完才拼得出合法查询串，
        // 否则 device_id 为空，上游直接 400
        await pool.ready()
        const account = pool.getEnabledAccounts()[0] || pool.getAllAccounts()[0]
        const raw = await requestUpstream(account)
        if (!raw.length) {
            if (cache.models.length) {
                logger.warn('MiniMax 模型目录刷新失败，沿用上次结果', 'MINIMAX')
                return cache.models
            }
            return []
        }
        const entries = raw.flatMap(toGatewayEntries)
        cache = { models: entries, expiresAt: Date.now() + CACHE_TTL_MS, fetchedAt: Date.now() }
        logger.info(`MiniMax 模型目录已更新，共 ${entries.length} 个（上游返回 ${raw.length} 个）`, 'MINIMAX')
        return entries
    })().finally(() => { inflight = null })
    return inflight
}

/** 合并上游目录与静态兜底条目（上游不可用时保证通道可见） */
const mergeCatalog = upstream => {
    const merged = [...upstream]
    for (const legacy of STATIC_MODELS) {
        if (!merged.some(item => item.id === legacy.id)) merged.push({ ...legacy })
    }
    if (!merged.some(item => item.isDefault)) {
        const m3 = merged.find(item => item.id === 'minimax-m3')
        if (m3) m3.isDefault = true
        else if (merged[0]) merged[0].isDefault = true
    }
    return merged
}

const buildModelCatalog = async () => {
    await pool.ready()
    if (pool.getEnabledAccounts().length === 0) return []
    const upstream = await fetchUpstreamModels()
    return upstream.length ? mergeCatalog(upstream) : STATIC_MODELS.map(item => ({ ...item }))
}

const getMinimaxModels = async () => {
    const models = await buildModelCatalog()
    return models.map(({
        id, object, created, owned_by, name, description, thinking, isDefault, aliasOf,
        contextLimit, contextWindowOptions, effortOptions, thinkingMode, upstreamModelId, available, unavailable_reason
    }) => ({
        id,
        object,
        created,
        owned_by,
        name,
        description,
        thinking,
        isDefault,
        ...(aliasOf ? { alias_of: aliasOf } : {}),
        ...(contextLimit ? { context_limit: contextLimit } : {}),
        ...(contextWindowOptions?.length ? { context_window_options: contextWindowOptions } : {}),
        ...(effortOptions?.length ? { effort_options: effortOptions } : {}),
        ...(thinkingMode ? { thinking_mode: thinkingMode } : {}),
        ...(upstreamModelId ? { upstream_model_id: upstreamModelId } : {}),
        available: available !== false,
        ...(unavailable_reason ? { unavailable_reason } : {})
    }))
}

/**
 * 手动指定上下文窗口时的档位吸附：从目录可选档里挑 ≤ 指定值的最大一档，
 * 避免把上游不认的数字发过去；目录没有可选档（如 M3）时原样透传，由上游校验。
 */
const snapContextWindow = (options, requested) => {
    const value = Number(requested) || 0
    if (!value) return 0
    const offered = (options || []).map(Number).filter(Boolean).sort((a, b) => a - b)
    if (!offered.length) return value
    const fit = offered.filter(option => option <= value)
    return fit.length ? fit[fit.length - 1] : offered[0]
}

/**
 * 网关模型 id -> 上游模型信息：跟随目录自动适配，上游加/撤模型无需改代码。
 * - thinking 变体按 -thinking 后缀识别；
 * - contextWindow 三级来源：请求体/env 手填值（吸附到合法档位）> 自动取目录里大于
 *   默认上下文的最大可选档（没有更大档就不带）；
 * - 目录冷缓存时限时等一次刷新（最多 2 秒），超时用静态表兜底，后台继续 warm；
 * - 返回 null 表示目录与静态表都没有该 id，调用方可回落账号默认模型。
 */
const resolveModel = async (gatewayId, requestedContextWindow = 0) => {
    const raw = String(gatewayId || '').trim().toLowerCase()
    if (!raw) return null
    const thinking = /-thinking$/.test(raw)
    const baseId = thinking ? raw.slice(0, -'-thinking'.length) : raw
    const lookup = () => {
        const entry = cache.models.find(item => item.id === baseId && item.upstreamModelId)
        if (!entry) return null
        const base = Number(entry.contextLimit) || 0
        const larger = (entry.contextWindowOptions || []).filter(value => Number(value) > base)
        return {
            upstreamModelId: String(entry.upstreamModelId),
            thinking,
            contextWindow: requestedContextWindow
                ? snapContextWindow(entry.contextWindowOptions, requestedContextWindow)
                : (larger.length ? Math.max(...larger) : 0)
        }
    }
    if (!(cache.models.length && cache.expiresAt > Date.now())) {
        await Promise.race([
            fetchUpstreamModels().catch(() => []),
            new Promise(resolve => setTimeout(resolve, 2000))
        ])
    }
    if (lookup()) return lookup()
    const fallbackModel = STATIC_UPSTREAM_BY_ID[baseId]
    if (!fallbackModel) return null
    return {
        upstreamModelId: fallbackModel,
        thinking,
        contextWindow: requestedContextWindow
            ? snapContextWindow([], requestedContextWindow)
            : (fallbackModel === 'MiniMax-M3.1-Flash' ? 1000000 : 0)
    }
}

module.exports = { getMinimaxModels, fetchUpstreamModels, resolveModel, snapContextWindow }

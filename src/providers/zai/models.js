const axios = require('axios')
const { logger } = require('../../utils/logger')
const config = require('../../config/index.js')
const { getZaiBaseUrl, ZAI_USER_AGENT } = require('./protocol.js')
const { getProxyAgent } = require('../../utils/proxy-helper')
const pool = require('./pool.js')

/**
 * z.ai 模型层：模型列表完全以上游 /api/models 实际返回为准
 * （需池内网页会话 JWT 鉴权），不做任何本地猜测/兜底——拉不到就展示为空，
 * 绑定/导入账号后自动出现。
 *
 * 模型路由规则（与 routes/chat.js 的分流一致）：
 *   - 显式前缀 `zai:`（如 zai:glm-4.7）→ z.ai
 *   - 裸 GLM 系列名（glm- 前缀，不区分大小写）→ z.ai
 *   - 其余 → qwen 原链路
 */
const ZAI_MODEL_PREFIX = 'zai:'

// 仅暴露 z.ai 当前实际可用的三个最新模型。id 是上游真实请求名，
// name/display_name 是控制台和 OpenAI models 接口使用的显示名。
// 顺序即前端下拉的默认优先级：glm-5.2 最稳定放第一。
// x-preview-l（GLM-5.3-Flash）是预览模型，实测经常不返回内容（回复区只有加载动画、
// 180s 超时），放最后避免被默认选中。
const ZAI_MODEL_DEFINITIONS = Object.freeze([
    Object.freeze({ id: 'glm-5.2', name: 'GLM-5.2' }),
    Object.freeze({ id: 'glm-5.3', name: 'GLM-5.3' }),
    Object.freeze({ id: 'x-preview-l', name: 'GLM-5.3-Flash' })
])
const ZAI_MODEL_MAP = new Map(ZAI_MODEL_DEFINITIONS.map(item => [item.id, item]))

const isZaiModel = (model) => {
    const normalized = String(model || '').trim().toLowerCase()
    if (!normalized) return false
    const upstreamId = normalized.startsWith(ZAI_MODEL_PREFIX)
        ? normalized.slice(ZAI_MODEL_PREFIX.length)
        : normalized
    return ZAI_MODEL_MAP.has(upstreamId)
}

/** 剥掉 zai: 前缀，得到发往上游的模型 id */
const stripZaiPrefix = (model) => {
    const normalized = String(model || '').trim().toLowerCase()
    return normalized.startsWith(ZAI_MODEL_PREFIX)
        ? normalized.slice(ZAI_MODEL_PREFIX.length)
        : normalized
}

let cachedModels = null
let cachedModelsAt = 0
let fetchPromise = null
let lastFetchFailedAt = 0

const isCacheExpired = () => {
    const ttl = config.modelsCacheTtl
    return ttl > 0 && Date.now() - cachedModelsAt > ttl * 1000
}

// 拉取失败后的重试冷却，避免每个请求都打一次上游
const FETCH_FAILURE_RETRY_MS = 60 * 1000

/** chat.z.ai 网页接口模型列表（需网页会话 JWT 鉴权） */
const fetchWebModels = async (token) => {
    const proxyAgent = getProxyAgent()
    const response = await axios.get(`${getZaiBaseUrl()}/api/models`, {
        timeout: 15000,
        validateStatus: () => true,
        ...(proxyAgent && { httpsAgent: proxyAgent, proxy: false }),
        headers: {
            'user-agent': ZAI_USER_AGENT,
            'accept': 'application/json, text/plain, */*',
            'origin': getZaiBaseUrl(),
            'referer': `${getZaiBaseUrl()}/`,
            ...(token && { 'authorization': `Bearer ${token}` })
        }
    })
    if (response.status !== 200) {
        logger.warn(`获取 z.ai 模型列表失败 (HTTP ${response.status})${token ? '' : '——尚未绑定账号，模型列表为空属正常'}`, 'ZAI')
        return null
    }
    return Array.isArray(response.data?.data) ? response.data.data : []
}

/**
 * 拉取上游真实模型列表。返回 OpenAI /v1/models 条目结构；
 * 失败或未登录时返回 []（不伪造模型）
 * @param {boolean} force - 强制刷新
 */
const getZaiModels = async (force = false) => {
    if (cachedModels && !force && !isCacheExpired()) return cachedModels
    if (!force && lastFetchFailedAt && Date.now() - lastFetchFailedAt < FETCH_FAILURE_RETRY_MS) {
        return cachedModels || []
    }
    if (fetchPromise) return fetchPromise

    await pool.ready()
    fetchPromise = (async () => {
        const raw = await fetchWebModels(pool.getAllAccounts()[0]?.token)
        if (raw === null) {
            lastFetchFailedAt = Date.now()
            return cachedModels || []
        }
        cachedModels = raw
            .map(item => {
                const id = String(item?.id || '').toLowerCase()
                const definition = ZAI_MODEL_MAP.get(id)
                if (!definition) return null
                return {
                    id: definition.id,
                    name: definition.name,
                    upstream_id: definition.id,
                    display_name: definition.name,
                    owned_by: 'zai',
                    zai_capabilities: (item?.capabilities && typeof item.capabilities === 'object') ? item.capabilities : {}
                }
            })
            .filter(Boolean)
        cachedModelsAt = Date.now()
        lastFetchFailedAt = 0
        logger.info(`z.ai 模型列表已更新，共 ${cachedModels.length} 个（上游实际返回）`, 'ZAI')
        return cachedModels
    })().catch(error => {
        lastFetchFailedAt = Date.now()
        logger.error(`获取 z.ai 模型列表失败: ${error.message}`, 'ZAI')
        return cachedModels || []
    }).finally(() => {
        fetchPromise = null
    })

    return fetchPromise
}

/**
 * 查询模型能力——仅透传上游 capabilities 声明，不本地推断。
 * 上游未声明时返回 null，由调用方按"未知"处理。
 * @param {string} modelId - 上游模型 id（已剥前缀）
 * @returns {Promise<Object|null>} 上游 capabilities 原始对象
 */
const getZaiModelCapabilities = async (modelId) => {
    const models = await getZaiModels()
    const normalized = String(modelId || '').toLowerCase()
    const found = models.find(m => m.id === normalized)
    if (!found || !found.zai_capabilities || Object.keys(found.zai_capabilities).length === 0) {
        return null
    }
    return found.zai_capabilities
}

module.exports = {
    ZAI_MODEL_PREFIX,
    ZAI_MODEL_DEFINITIONS,
    isZaiModel,
    stripZaiPrefix,
    getZaiModels,
    getZaiModelCapabilities
}




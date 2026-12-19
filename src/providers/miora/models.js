const axios = require('axios')
const config = require('../../config/index.js')
const { logger } = require('../../utils/logger')
const { listModels: nativeModelList } = require('./browser.js')

/**
 * miora 模型层。
 *
 * 两种运行模式（由 MIORA_BRIDGE_URL 决定）：
 *   - 未配置（默认）：走本地 puppeteer 驱动，模型表取本地定义（与页面下拉一致）
 *   - 已配置：转发到外部 Miora Bridge，模型列表从它的 /v1/models 拉取（兜底模式）
 *
 * 模型路由规则（与 routes/chat.js 的分流一致）：
 *   - 显式前缀 `miora:`（如 miora:hy3）→ miora
 *   - 其余 → 其他通道（qwen 兜底）
 */
const MIORA_MODEL_PREFIX = 'miora:'

// 桥接是本地服务，列表接口应当即时返回；超时留给上层聚合的 10s 兜底
const MODEL_LIST_TIMEOUT_MS = 10_000

const isMioraModel = model => /^miora[:\-]/i.test(String(model || ''))

/** 剥掉 miora: / miora- 前缀，得到发往上游的模型 id */
const stripMioraPrefix = (model) => {
    const normalized = String(model || '').trim()
    return isMioraModel(normalized) ? normalized.slice(MIORA_MODEL_PREFIX.length) : normalized
}

const bridgeBaseUrl = () => String(config.mioraBridgeUrl || '').replace(/\/+$/, '')

/** 是否使用外部 Miora Bridge 转发（配了地址才走，否则用本地驱动） */
const useBridge = () => Boolean(bridgeBaseUrl())

const bridgeHeaders = () => {
    const headers = { 'Content-Type': 'application/json' }
    if (config.mioraBridgeApiKey) headers.Authorization = `Bearer ${config.mioraBridgeApiKey}`
    return headers
}

const decorate = id => ({
    // id 与 display_name 都带前缀：前端下拉展示 display_name，
    // 不带前缀时 miora 的裸名（auto / hy3）无法与其他通道区分
    id: `${MIORA_MODEL_PREFIX}${id}`,
    name: id,
    upstream_id: id,
    display_name: `${MIORA_MODEL_PREFIX}${id}`,
    owned_by: 'miora'
})

/**
 * 桥接模式：拉取 Miora Bridge 的模型列表。
 *
 * 注意：Miora Bridge 跑在 127.0.0.1，必须显式 proxy:false——
 * 本机设了系统代理，axios 默认会读 HTTP_PROXY/http_proxy，否则 localhost 会拿到 502。
 */
const fetchBridgeModels = async () => {
    try {
        const { data } = await axios.get(`${bridgeBaseUrl()}/v1/models`, {
            proxy: false,
            timeout: MODEL_LIST_TIMEOUT_MS,
            headers: bridgeHeaders()
        })
        const list = Array.isArray(data?.data) ? data.data : []
        return list.map(item => String(item?.id || '').trim()).filter(Boolean)
    } catch (error) {
        // 拉不到就展示为空，绝不影响其他通道的模型列表
        logger.warn(`获取 miora 模型列表失败: ${error.message}`, 'MIORA')
        return []
    }
}

const getMioraModels = async () => {
    const ids = useBridge() ? await fetchBridgeModels() : nativeModelList()
    return ids.map(decorate)
}

module.exports = {
    MIORA_MODEL_PREFIX,
    isMioraModel,
    stripMioraPrefix,
    getMioraModels,
    bridgeBaseUrl,
    bridgeHeaders,
    useBridge
}

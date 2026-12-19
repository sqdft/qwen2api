const axios = require('axios')
const accountManager = require('../utils/account.js')
const { getSsxmodItna, getSsxmodItna2 } = require('../utils/ssxmod-manager')
const { buildQwenCookie, buildQwenAuthHeaders, qwenUaHeaders } = require('../utils/qwen-headers')
const { getProxyAgent, getChatBaseUrl, applyProxyToAxiosConfig } = require('../utils/proxy-helper')
const { generateUUID, getTimezoneHeader } = require('../utils/tools.js')
const { logger } = require('../utils/logger')
const config = require('../config/index.js')

let cachedModels = null
let cachedModelsAt = 0
let fetchPromise = null

// 缓存是否已过期（modelsCacheTtl = 0 表示永不过期）
const isCacheExpired = () => {
    return config.modelsCacheTtl > 0 && Date.now() - cachedModelsAt > config.modelsCacheTtl * 1000
}

const getLatestModels = async (force = false) => {
    // 如果有缓存、未过期且不强制刷新，直接返回
    if (cachedModels && !force && !isCacheExpired()) {
        return cachedModels
    }

    // 如果正在获取，返回当前的 Promise
    if (fetchPromise) {
        return fetchPromise
    }

    const chatBaseUrl = getChatBaseUrl()
    // 一次取出账户对象，token 与 proxy 走同一个账号，避免 round-robin 错位
    const account = accountManager.getAccount()
    // 模型列表也走新鉴权：确保凭据新鲜（缓存命中时几乎零开销）
    if (account?.email) {
        try {
            await require('../providers/qwen/keeper').ensureCredentials(account)
        } catch (_) {}
    }
    const proxyAgent = getProxyAgent(account)

    const requestConfig = {
        headers: {
            ...qwenUaHeaders(),
            'referer': `${chatBaseUrl}/`,
            'accept-language': 'zh-CN,zh;q=0.9',
            'content-type': 'application/json',
            'accept': '*/*',
            'accept-encoding': 'gzip, deflate, br, zstd',
            // WAF 客户端标识头
            ...buildQwenAuthHeaders(account, account?.token),
            'timezone': getTimezoneHeader(),
            'x-request-id': generateUUID(),
            'connection': 'keep-alive',
            ...(account?.token && {
                'cookie': buildQwenCookie(account, account.token)
            }),
            'origin': chatBaseUrl,
            'host': chatBaseUrl.replace('https://', ''),
            'sec-fetch-dest': 'empty',
            'sec-fetch-mode': 'cors',
            'sec-fetch-site': 'same-origin',
        }
    }

    // 添加代理配置
    if (proxyAgent) {
        requestConfig.httpsAgent = proxyAgent
        requestConfig.proxy = false
    }

    fetchPromise = axios.get(`${chatBaseUrl}/api/models`, requestConfig).then(response => {
        cachedModels = response.data.data
        cachedModelsAt = Date.now()
        fetchPromise = null
        return cachedModels
    }).catch(error => {
        logger.error(`获取模型列表失败: ${error.message}`, 'MODEL')
        fetchPromise = null
        // 刷新失败时回退到旧缓存，避免返回空列表；重置时间戳以免每个请求都重试
        if (cachedModels) {
            cachedModelsAt = Date.now()
            return cachedModels
        }
        return []
    })

    return fetchPromise
}

/**
 * 根据聊天类型获取默认模型
 * @param {string} chatType - 聊天类型
 * @returns {Promise<string|null>} 默认模型 ID
 */
const getDefaultModelByChatType = async (chatType) => {
    const models = await getLatestModels()

    const matchedModel = models.find(model => model?.info?.meta?.chat_type?.includes(chatType))
    return matchedModel?.id || null
}

module.exports = {
    getLatestModels,
    getDefaultModelByChatType
}

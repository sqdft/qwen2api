const config = require('../config/index.js')
const { HttpsProxyAgent } = require('https-proxy-agent')

// 按代理 URL 缓存 agent 实例（多账号共享同一代理时复用同一个 agent）
const proxyAgents = new Map()

// 接受 http/https/socks5 协议；正则故意宽松，仅拦截最常见的拼写错误
// （缺少协议、错误协议如 'htp://'），不强制 host 形态以免拒绝合法的
// 含用户名/密码、IPv6、自定义路径的代理 URL
const PROXY_URL_REGEX = /^(https?|socks5):\/\/[^\s]+$/i

// 「直连」哨兵值：账号代理栏填 direct / none / off 表示**绕过全局 PROXY_URL 直连**。
// 用途：国内服务（如 chat.qwen.ai）走境外出口会因 IP 与设备指纹不匹配而触发风控，
// 这类账号需要显式直连；同时保留全局代理供其他渠道（MiniMax 等）使用。
const DIRECT_PROXY_SENTINELS = new Set(['direct', 'none', 'off'])
const isDirectProxyValue = (value) => DIRECT_PROXY_SENTINELS.has(String(value || '').trim().toLowerCase())

/**
 * 校验代理 URL 格式
 * 空值（null/undefined/空字符串）视为合法（表示"无账号级代理"）
 * 直连哨兵值（direct/none/off）也合法
 * @param {string|null|undefined} url
 * @returns {boolean}
 */
const isValidProxyUrl = (url) => {
    if (url === null || url === undefined || url === '') return true
    if (typeof url !== 'string') return false
    const trimmed = url.trim()
    if (!trimmed) return true
    if (isDirectProxyValue(trimmed)) return true
    return PROXY_URL_REGEX.test(trimmed)
}

/**
 * 解析账号实际使用的代理 URL
 * 优先级: account.proxy > 全局 PROXY_URL > 不使用代理
 * account.proxy 为直连哨兵（direct/none/off）时返回 null，绕过全局代理
 * @param {Object} [account] - 账号对象（可选）
 * @returns {string|null}
 */
const resolveProxyUrl = (account) => {
    if (account && typeof account.proxy === 'string' && account.proxy.trim()) {
        const raw = account.proxy.trim()
        if (isDirectProxyValue(raw)) return null
        return raw
    }
    return config.proxyUrl || null
}

/**
 * 根据 URL 获取或创建代理 agent
 * @param {string|null} url
 * @returns {HttpsProxyAgent|undefined}
 */
const getOrCreateAgent = (url) => {
    if (!url) return undefined
    let agent = proxyAgents.get(url)
    if (!agent) {
        agent = new HttpsProxyAgent(url)
        proxyAgents.set(url, agent)
    }
    return agent
}

/**
 * 获取代理 Agent
 * @param {Object} [account] - 账号对象（可选）。未传则回退到全局 PROXY_URL
 * @returns {HttpsProxyAgent|undefined}
 */
const getProxyAgent = (account) => {
    return getOrCreateAgent(resolveProxyUrl(account))
}

/**
 * 显式失效缓存中的某个代理 agent
 * 当账号代理 URL 被修改或删除时调用，释放底层 socket
 * @param {string|null} url
 */
const invalidateProxyAgent = (url) => {
    if (!url) return
    const agent = proxyAgents.get(url)
    if (!agent) return
    try {
        if (typeof agent.destroy === 'function') {
            agent.destroy()
        }
    } catch (_) {
        // destroy 失败不影响后续逻辑
    }
    proxyAgents.delete(url)
}

/**
 * 获取 Chat API 基础 URL
 * @returns {string}
 */
const getChatBaseUrl = () => config.qwenChatProxyUrl

/**
 * 获取 CLI API 基础 URL
 * @returns {string}
 */
const getCliBaseUrl = () => config.qwenCliProxyUrl

/**
 * 为 axios 请求配置添加代理设置
 * 注意：account 作为第二个可选参数以保持向后兼容（旧调用点只传 requestConfig）
 * @param {Object} [requestConfig] - axios 请求配置对象
 * @param {Object} [account] - 账号对象（可选）
 * @returns {Object}
 */
const applyProxyToAxiosConfig = (requestConfig = {}, account) => {
    const proxyAgent = getProxyAgent(account)
    if (proxyAgent) requestConfig.httpsAgent = proxyAgent
    // 无论是否有代理都显式关闭 axios 的"环境变量代理"回退：
    // 服务进程可能继承 http_proxy/https_proxy（开发机常见），不关掉的话
    // "直连"（账号代理为空或 direct 哨兵）会被静默劫持到该代理上。
    requestConfig.proxy = false
    return requestConfig
}

/**
 * 为 fetch 请求配置添加代理设置
 * @param {Object} [fetchOptions] - fetch 请求配置对象
 * @param {Object} [account] - 账号对象（可选）
 * @returns {Object}
 */
const applyProxyToFetchOptions = (fetchOptions = {}, account) => {
    const proxyAgent = getProxyAgent(account)
    if (proxyAgent) {
        fetchOptions.agent = proxyAgent
    }
    return fetchOptions
}

module.exports = {
    resolveProxyUrl,
    getProxyAgent,
    invalidateProxyAgent,
    getChatBaseUrl,
    getCliBaseUrl,
    applyProxyToAxiosConfig,
    applyProxyToFetchOptions,
    isValidProxyUrl
}

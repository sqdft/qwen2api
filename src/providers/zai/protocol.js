const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const config = require('../../config/index.js')

/**
 * z.ai（国际版 chat.z.ai）上游协议层
 * 协议参考：izaart95-jpg/GLM-Free-API (internal/zbridge)。
 * 上游改版时优先核对本文件的三个常量与签名流程。
 */

// WAF 签名盐值（z.ai 前端内置常量）
const ZAI_SALT_KEY = 'key-@@@@)))()((9))-xxxx&&&%%%%%'
// 前端版本号：可被 ZAI_FE_VERSION 覆盖；上游页面改版后从首页 HTML 重新抓取
const ZAI_DEFAULT_FE_VERSION = 'prod-fe-1.1.96'
const ZAI_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36'
// 签名 query 里 user_agent 参数用的是短版本 UA（对齐上游前端行为）
const ZAI_QUERY_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0'

const getZaiBaseUrl = () => config.zaiBaseUrl
const getZaiFeVersion = () => config.zaiFeVersion || ZAI_DEFAULT_FE_VERSION

/**
 * 解码 z.ai JWT（base64url payload），取 user_id / email / 过期时间
 * @param {string} token - JWT
 * @returns {{ userId: string, email: string, exp: number|null }|null}
 */
const decodeZaiJwt = (token) => {
    try {
        const parts = String(token || '').split('.')
        if (parts.length < 2) return null
        const payloadB64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
        const padded = payloadB64 + '='.repeat((4 - payloadB64.length % 4) % 4)
        const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf-8'))
        return {
            userId: payload.id ? String(payload.id) : '',
            email: payload.email ? String(payload.email) : '',
            exp: Number.isFinite(payload.exp) ? payload.exp : null
        }
    } catch (error) {
        return null
    }
}

const hmacSha256Hex = (key, message) =>
    crypto.createHmac('sha256', key).update(message).digest('hex')

/**
 * 生成 x-signature：
 *   wKey      = HMAC-SHA256(SALT_KEY, floor(tsMs/300000))          —— 5 分钟时间桶
 *   signature = HMAC-SHA256(wKey, sortedPayload|promptB64|timestamp)
 *   sortedPayload = "k,v" 对按 key 排序后逗号连接（requestId,timestamp,user_id）
 * @param {Object} params
 * @param {string} params.saltKey - 盐值
 * @param {string} params.requestId - 本次请求 UUID
 * @param {string} params.timestamp - 毫秒时间戳字符串
 * @param {string} params.userId - JWT 中的 user id
 * @param {string} params.prompt - 本次请求提示词原文
 * @returns {string} hex 签名
 */
const generateZaiSignature = ({ saltKey, requestId, timestamp, userId, prompt }) => {
    const tsMs = Number(timestamp)
    const bucket = Math.floor(tsMs / 300000)
    const wKey = hmacSha256Hex(saltKey, String(bucket))

    const pairs = [
        ['requestId', requestId],
        ['timestamp', timestamp],
        ['user_id', userId]
    ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([k, v]) => `${k},${v}`)

    const sortedPayload = pairs.join(',')
    const promptB64 = Buffer.from(String(prompt || '').trim(), 'utf-8').toString('base64')
    return hmacSha256Hex(wKey, `${sortedPayload}|${promptB64}|${timestamp}`)
}

const getTimezoneInfo = () => {
    let timezone = 'UTC'
    try {
        timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch (error) { /* keep UTC */ }
    return {
        timezone,
        timezoneOffset: -new Date().getTimezoneOffset()
    }
}

/**
 * 构造 z.ai 当前网页端使用的 completions 签名参数。
 *
 * 当前 chat.z.ai 前端走 `/api/chat/completions`，签名放在
 * `X-Signature` 请求头；旧实现只计算签名但没有把它发出去，且仍请求
 * 旧的 `/api/v2/chat/completions`，上游改版后会直接返回 405。
 *
 * @param {Object} params
 * @param {string} params.token - JWT
 * @param {string} params.userId - JWT user id
 * @param {string} params.prompt - 提示词原文
 * @returns {{query: string, signature: string, timestamp: string}}
 */
const buildSignedRequest = ({ token, userId, prompt }) => {
    const tsMs = Date.now()
    const timestamp = String(tsMs)
    const requestId = crypto.randomUUID()
    const { timezone, timezoneOffset } = getTimezoneInfo()
    const baseUrl = getZaiBaseUrl()
    const base = new URL(baseUrl)

    const signature = generateZaiSignature({
        saltKey: ZAI_SALT_KEY,
        requestId,
        timestamp,
        userId,
        prompt
    })

    // 对齐 chat.z.ai 前端 ane() 生成的 urlParams。服务端重点校验
    // timestamp/requestId/user_id/signature_timestamp，其余字段用于保留
    // 浏览器请求形态，降低风控误判。
    const params = new URLSearchParams({
        timestamp,
        requestId,
        user_id: userId || '',
        version: '0.0.1',
        platform: 'web',
        token: token || '',
        user_agent: ZAI_USER_AGENT,
        language: 'en-US',
        languages: 'en-US,en',
        cookie_enabled: 'true',
        screen_width: '1920',
        screen_height: '1080',
        screen_resolution: '1920x1080',
        viewport_height: '941',
        viewport_width: '1920',
        viewport_size: '1920x1080',
        color_depth: '24',
        pixel_ratio: '1',
        current_url: `${baseUrl}/`,
        pathname: '/',
        search: '',
        hash: '',
        host: base.host,
        hostname: base.hostname,
        protocol: `${base.protocol}`,
        referrer: `${baseUrl}/`,
        title: 'Z.ai - Advanced AI Chatbot & Agent powered by GLM-5.3-Flash',
        timezone,
        timezone_offset: String(timezoneOffset),
        local_time: new Date().toString(),
        utc_time: new Date().toISOString(),
        is_mobile: 'false',
        is_touch: 'false',
        max_touch_points: '0',
        browser_name: 'Chrome',
        os_name: 'Windows',
        signature_timestamp: timestamp
    })

    return { query: params.toString(), signature, timestamp }
}

// 兼容旧调用方：只需要 query 时仍返回字符串。
const buildSignedQuery = params => buildSignedRequest(params).query

/**
 * 从站点首页 HTML 抓取当前前端版本号（feVersion）。
 * 上游改版后 x-fe-Version 过旧会被 WAF 拦截，此时调用一次自动对齐。
 * @returns {Promise<string|null>} 抓到的版本号，失败返回 null
 */

const scrapeZaiFeVersion = async () => {
    try {
        const axios = require('axios')
        const { getProxyAgent } = require('../../utils/proxy-helper')
        const proxyAgent = getProxyAgent()
        const response = await axios.get(getZaiBaseUrl(), {
            timeout: 15000,
            ...(proxyAgent && { httpsAgent: proxyAgent, proxy: false }),
            headers: { 'user-agent': ZAI_USER_AGENT },
            // 只需要响应头与 HTML 头部，限流读取体积
            maxContentLength: 5 * 1024 * 1024
        })
        const html = String(response.data || '')
        const match = html.match(/prod-fe-[0-9]+\.[0-9]+\.[0-9]+/)
        return match ? match[0] : null
    } catch (error) {
        return null
    }
}

/**
 * 生成绑定/会话浏览器专用的 PAC 脚本内容
 * chat.z.ai → 走配置的代理（国际版页面）；其余（阿里云验证码/RUM、chatglm.cn 埋点等
 * 国内依赖）→ 直连。这样无论 Clash 处于什么模式，绑定窗口的分流都自洽。
 * @returns {string} PAC 脚本内容
 */
const getZaiPacContent = () => {
    const proxyAddr = config.proxyUrl
        ? config.proxyUrl.replace(/^(https?|socks5):\/\//, '')
        : ''
    const proxyRule = proxyAddr ? `PROXY ${proxyAddr}` : 'DIRECT'
    return `// z.ai binding PAC — generated by qwen2api
function FindProxyForURL(url, host) {
    host = host.toLowerCase();
    if (dnsDomainIs(host, "chat.z.ai") || dnsDomainIs(host, ".z.ai")) {
        return "${proxyRule}";
    }
    return "DIRECT";
}
`
}

/**
 * 写出 PAC 文件（file:// 方式 Chrome 可能拒绝加载，优先用 HTTP 路由，
 * 此函数保留作后备）
 * @returns {string} PAC 文件绝对路径
 */
const ensureZaiPacFile = () => {
    const pacPath = path.join(__dirname, '../../../data/zai-binding.pac')
    fs.mkdirSync(path.dirname(pacPath), { recursive: true })
    fs.writeFileSync(pacPath, getZaiPacContent(), 'utf-8')
    return pacPath
}

module.exports = {
    ZAI_SALT_KEY,
    ZAI_DEFAULT_FE_VERSION,
    ZAI_USER_AGENT,
    ZAI_QUERY_USER_AGENT,    getZaiBaseUrl,
    getZaiFeVersion,
    decodeZaiJwt,
    generateZaiSignature,
    buildSignedRequest,
    buildSignedQuery,    scrapeZaiFeVersion,
    getZaiPacContent,
    ensureZaiPacFile
}


// MiniMax Agent 网页请求签名（按公开逆向文档自行实现，未复制任何 GPL 代码）
// x-signature = MD5(秒级时间戳 + 固定盐 + 请求体JSON)
// yy          = MD5(encodeURIComponent(带参URL) + '_' + 请求体JSON + MD5(毫秒时间戳) + 'ooui')
const crypto = require('crypto')

const X_SIG_SECRET = 'I*7Cf%WZ#S&%1RlZJ&C2'
const md5 = text => crypto.createHash('md5').update(String(text), 'utf8').digest('hex')

// 与 JS encodeURIComponent 对齐：不编码 A-Z a-z 0-9 - _ . ! ~ * ' ( )
const encodeUriComponent = text => encodeURIComponent(text).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
const jsString = value => value === null || value === undefined ? 'null' : typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value)
// 与参考实现 -int(time.timezone) 对齐：单位为秒（东八区 = 28800）
const timezoneOffset = () => -new Date().getTimezoneOffset() * 60

/**
 * 组装客户端元数据查询串（字段与顺序对齐网页端 mC() + L()）
 * @returns {Record<string, string|number>}
 */
const clientMetadata = ({ timestampMs, token = '', uuid = '', deviceId = '', userId = 0, opTicket = '', screenWidth = 0, screenHeight = 0, deviceMemory = 0, cpuCoreNum = 0, browserLanguage = '', browserPlatform = '', region = 'cn' }) => {
    // 区域决定语言与 region 参数：cn → zh/zh/cn；global → en/en/en（国际站网页端行为）
    const isGlobal = region === 'global'
    const lang = isGlobal ? 'en' : 'zh'
    const params = {
        device_platform: 'web',
        biz_id: 3,
        app_id: '3001',
        version_code: '22201',
        unix: timestampMs,
        timezone_offset: timezoneOffset(),
        sys_language: lang,
        lang
    }
    if (uuid) params.uuid = uuid
    if (deviceId) params.device_id = deviceId
    params.os_name = 'Windows'
    params.browser_name = 'Chrome'
    if (deviceMemory) params.device_memory = deviceMemory
    if (cpuCoreNum) params.cpu_core_num = cpuCoreNum
    if (browserLanguage) params.browser_language = browserLanguage
    if (browserPlatform) params.browser_platform = browserPlatform
    if (userId) params.user_id = userId
    if (opTicket) params.op_ticket = opTicket
    if (screenWidth) params.screen_width = screenWidth
    if (screenHeight) params.screen_height = screenHeight
    params.unix = timestampMs
    if (token) params.token = token
    params.client = 'web'
    params.region = isGlobal ? 'en' : 'cn'
    return params
}

/** 与 JS URLSearchParams 对齐的 application/x-www-form-urlencoded 编码：!'()*~ 也编码、空格转 + */
const formEncode = text => encodeURIComponent(String(text))
    .replace(/[!'()*~]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+')

/** 与 JS URLSearchParams 行为对齐：值全部 String()、空格转 +、保持插入顺序 */
const buildUrlWithParams = (path, params) => {
    const qs = Object.entries(params).map(([key, value]) => `${formEncode(key)}=${formEncode(value)}`).join('&')
    return `${path}${path.includes('?') ? '&' : '?'}${qs}`
}

const computeXSignature = (timestampSec, bodyStr) => md5(`${timestampSec}${X_SIG_SECRET}${bodyStr || ''}`)

const computeYy = (signedPath, bodyStr, timestampMs, method = 'POST') => {
    // 请求体按网页端 JSON.parse 后再 stringify 的规范形参与签名（POST 无体时为 "{}"）
    let normalized = '{}'
    if (method.toUpperCase() === 'POST' && bodyStr) {
        try { normalized = JSON.stringify(JSON.parse(bodyStr)) } catch (_) { normalized = bodyStr }
    }
    return md5(`${encodeUriComponent(signedPath)}_${normalized}${md5(String(timestampMs))}ooui`)
}

/**
 * 生成一次请求的完整签名要素
 * @param {Object} options
 * @param {string} options.bodyStr - 请求体 JSON 字符串
 * @param {Object} options.identity - 账号运行时参数（token/uuid/deviceId/userId/opTicket/屏幕与设备信息）
 * @param {string} options.urlPath - API 路径（如 /archon/api/v1/session）
 * @param {number} [options.timestampSec]
 * @returns {{ timestampSec: number, timestampMs: number, signedPath: string, headers: Object }}
 */
const signRequest = ({ bodyStr = '', identity, urlPath, timestampSec = Math.floor(Date.now() / 1000) }) => {
    const timestampMs = timestampSec * 1000
    const params = clientMetadata({ timestampMs, ...identity })
    const signedPath = buildUrlWithParams(urlPath, params)
    return {
        timestampSec,
        timestampMs,
        signedPath,
        headers: {
            'x-timestamp': String(timestampSec),
            'x-signature': computeXSignature(timestampSec, bodyStr),
            yy: computeYy(signedPath, bodyStr, timestampMs)
        }
    }
}

module.exports = { md5, encodeUriComponent, formEncode, jsString, clientMetadata, buildUrlWithParams, computeXSignature, computeYy, signRequest, X_SIG_SECRET }

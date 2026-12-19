/**
 * chat.qwen.ai 请求头 / 凭据构造（集中一处，避免 request.js / models-map.js / upload.js 各写一份）。
 *
 * 背景（2026-10-17 实测）：
 *   我们原先按 2026-07-31 的网页版（FE 0.2.81）对齐，当时线上就是 0.2.81，所以能跑通。
 *   上游后来升到 FE 0.3.19，鉴权与反爬链路整体换了：
 *     - 鉴权从「cookie token=<jwt>」改为「Authorization: Bearer <15 分钟短期 access_token>」；
 *     - 反爬要求阿里云 WAF cookie 链（acw_tc / x-ap / cna / tfstk / isg / aui / sca / atpsida ...），
 *       自造的 ssxmod_itna(2) 已不够；
 *     - 新增指纹头 bx-umidtoken / bx-ua / bx-v；
 *     - Version 头升到 0.3.19，UA 为 Chrome/155。
 *   旧组合现在会被阿里云 WAF 判可疑（RGV587），或即使过了 WAF 也被应用层拒（Bad_Request）。
 *
 * 因此：绑定窗口里额外抓取「真实 cookie 罐 + access_token」，按账号存下来（data.json 的
 * qwenCookies / qwenAccessToken / qwenAccessTokenExpires），请求时优先使用；没有抓过就退回
 * 旧的自造 ssxmod 方案，保证行为向后兼容。
 */
const { getSsxmodItna, getSsxmodItna2 } = require('./ssxmod-manager')

/** 与线上网页版对齐的常量（改动前先核对 chat.qwen.ai 实际发出的请求头） */
const QWEN_FE_VERSION = '0.3.19'
const QWEN_BX_V = '2.5.37'
const QWEN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
const QWEN_SEC_CH_UA = '"Google Chrome";v="155", "Chromium";v="155", "Not(A:Brand";v="24"'

/**
 * access_token 是否仍可用（预留 3 分钟余量；页面自己刷新时拿到的通常是 15 分钟有效期的令牌）
 * @param {Object} [account]
 * @returns {boolean}
 */
const hasFreshAccessToken = (account) => {
    const token = account?.qwenAccessToken
    if (!token) return false
    const expires = Number(account?.qwenAccessTokenExpires || 0)
    if (!expires) return false
    return expires * 1000 - Date.now() > 3 * 60 * 1000
}

/**
 * 构造 Cookie 头。
 * - 有真实 cookie 罐：以罐为基础（补齐 ssxmod），**不再附加 token=**（实测真实罐 + 旧式
 *   token cookie 会被判 Unauthorized，鉴权改走 Authorization 头）。
 * - 无真实罐：保持历史行为（自造 ssxmod + token cookie）。
 * @param {Object} [account] - 账号对象
 * @param {string} token - 账号令牌（JWT）
 * @returns {string}
 */
const buildQwenCookie = (account, token) => {
    const jar = typeof account?.qwenCookies === 'string' ? account.qwenCookies.trim() : ''
    if (jar) {
        const parts = jar.split(';').map(item => item.trim()).filter(Boolean)
        const has = name => parts.some(item => item.toLowerCase().startsWith(`${name.toLowerCase()}=`))
        if (!has('ssxmod_itna')) parts.push(`ssxmod_itna=${getSsxmodItna()}`)
        if (!has('ssxmod_itna2')) parts.push(`ssxmod_itna2=${getSsxmodItna2()}`)
        // 罐里若残留 token=（网页端已不再使用），去掉以免与 Authorization 冲突
        return parts.filter(item => !item.toLowerCase().startsWith('token=')).join('; ')
    }
    return `token=${token};ssxmod_itna=${getSsxmodItna()};ssxmod_itna2=${getSsxmodItna2()}`
}

/**
 * 构造 chat.qwen.ai 的鉴权相关头（Authorization / bx-* / Version 等）。
 * @param {Object} [account] - 账号对象
 * @param {string} token - 账号令牌
 * @returns {Object} 可直接展开进 axios headers 的对象
 */
const buildQwenAuthHeaders = (account, token) => {
    const headers = {
        source: 'web',
        version: QWEN_FE_VERSION,
        'bx-v': QWEN_BX_V
    }
    if (hasFreshAccessToken(account)) {
        headers.authorization = `Bearer ${account.qwenAccessToken}`
    }
    return headers
}

/** 与线上网页版对齐的 UA / sec-ch-ua 头（供各请求点统一使用） */
const qwenUaHeaders = () => ({
    'sec-ch-ua': QWEN_SEC_CH_UA,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'user-agent': QWEN_UA
})

module.exports = {
    QWEN_FE_VERSION,
    QWEN_BX_V,
    QWEN_UA,
    QWEN_SEC_CH_UA,
    hasFreshAccessToken,
    buildQwenCookie,
    buildQwenAuthHeaders,
    qwenUaHeaders
}

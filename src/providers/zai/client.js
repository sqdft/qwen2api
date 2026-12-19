const axios = require('axios')
const crypto = require('crypto')
const config = require('../../config/index.js')
const { logger } = require('../../utils/logger')
const AccountRotator = require('../../utils/account-rotator')
const { getProxyAgent } = require('../../utils/proxy-helper')
const pool = require('./pool.js')
const oracle = require('./oracle.js')
const {
    getZaiBaseUrl,
    getZaiFeVersion,
    ZAI_USER_AGENT,
    buildSignedRequest,
    decodeZaiJwt
} = require('./protocol.js')

/**
 * z.ai 上游客户端：签名请求、WAF 405 熔断（IP 级，全局共享）、
 * 401 换号重试、传输错误重试。
 *
 * WAF 语义（对齐 GLM-Free-API 的 waf.go）：
 *   - 拦截特征：405/403 + HTML（含 errors.aliyun.com 等标记），是 IP 级粘性封禁
 *   - 熔断期间所有请求快速失败（503 + Retry-After），不发任何签名请求，
 *     避免加重封禁；后台裸 POST 探测（无签名、不带 captcha），解除即恢复
 */

const WAF_BLOCK_MARKERS = [
    'blocked as it may cause potential threats',
    'errors.aliyun.com',
    '您的访问被阻断'
]
const WAF_BASE_COOLDOWN_MS = 60 * 1000
const WAF_MAX_COOLDOWN_MS = 30 * 60 * 1000

const wafBreaker = {
    blockedUntil: 0,
    cooldown: WAF_BASE_COOLDOWN_MS,
    probing: false,

    isBlocked() {
        return Date.now() < this.blockedUntil
    },

    recordBlock() {
        this.blockedUntil = Date.now() + this.cooldown
        this.cooldown = Math.min(this.cooldown * 2, WAF_MAX_COOLDOWN_MS)
        logger.warn(`z.ai WAF 熔断开启，冷却 ${Math.round((this.blockedUntil - Date.now()) / 1000)}s`, 'ZAI')
        this._scheduleProbe()
    },

    recordSuccess() {
        if (this.blockedUntil !== 0 || this.cooldown !== WAF_BASE_COOLDOWN_MS) {
            logger.success('z.ai WAF 熔断解除，恢复正常服务', 'ZAI')
        }
        this.blockedUntil = 0
        this.cooldown = WAF_BASE_COOLDOWN_MS
    },

    _scheduleProbe() {
        if (this.probing) return
        this.probing = true
        const probe = async () => {
            try {
                const proxyAgent = getProxyAgent()
                const response = await axios.post(`${getZaiBaseUrl()}/api/v2/chat/completions`, {}, {
                    timeout: 15000,
                    validateStatus: () => true,
                    ...(proxyAgent && { httpsAgent: proxyAgent, proxy: false }),
                    headers: {
                        'user-agent': ZAI_USER_AGENT,
                        'content-type': 'application/json',
                        'accept': 'application/json, text/plain, */*',
                        'accept-language': 'en-US,en;q=0.9'
                    }
                })
                const body = typeof response.data === 'string' ? response.data.slice(0, 2048) : ''
                if (isWafBlockBody(response.status, body)) {
                    // 仍被拦截：继续等待，退避已在上一次 recordBlock 翻倍
                    setTimeout(probe, Math.min(this.cooldown, WAF_MAX_COOLDOWN_MS))
                    return
                }
                // 任何非拦截响应（401/400 JSON 也算）都证明 IP 已解封
                this.probing = false
                this.recordSuccess()
            } catch (error) {
                // 传输错误视为仍被拦截，稍后再探
                setTimeout(probe, Math.min(this.cooldown, WAF_MAX_COOLDOWN_MS))
            }
        }
        setTimeout(probe, this.cooldown)
    }
}

const isWafBlockBody = (status, bodyText) => {
    if (status !== 405 && status !== 403) return false
    if (!bodyText || !bodyText.includes('<')) return false
    return WAF_BLOCK_MARKERS.some(marker => bodyText.includes(marker))
}

/** 读取可能为 stream 的错误响应体前若干字节（WAF 判定 / 错误信息提取） */
const readErrorBody = (errorResponse) => new Promise(resolve => {
    const data = errorResponse?.data
    if (!data) return resolve('')
    if (typeof data === 'string') return resolve(data.slice(0, 4096))
    if (!data.on || typeof data.on !== 'function') {
        try { return resolve(JSON.stringify(data).slice(0, 4096)) } catch (_) { return resolve('') }
    }
    let text = ''
    let settled = false
    const finish = () => { if (!settled) { settled = true; resolve(text.slice(0, 4096)) } }
    const timer = setTimeout(finish, 3000)
    data.on('data', chunk => {
        text += Buffer.from(chunk).toString('utf-8')
        if (text.length > 8192) finish()
    })
    data.on('end', () => { clearTimeout(timer); finish() })
    data.on('error', () => { clearTimeout(timer); finish() })
})

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 前端 variables 模板变量的时间格式（对齐 chat.z.ai 前端行为） */
const formatNow = (kind) => {
    const now = new Date()
    if (kind === 'date') return now.toLocaleDateString('sv-SE')
    if (kind === 'time') return now.toTimeString().slice(0, 8)
    if (kind === 'weekday') return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][now.getDay()]
    const pad = n => String(n).padStart(2, '0')
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/**
 * 发送 z.ai 聊天请求
 * @param {Object} params
 * @param {string} params.model - 上游模型 id（已剥 zai: 前缀）
 * @param {Array<Object>} params.messages - z.ai 格式消息 [{role, content}]
 * @param {string} params.prompt - 签名用提示词（最后一条用户消息文本）
 * @param {boolean} [params.thinking=true] - 是否启用思考
 * @param {string} [params.reasoningEffort] - high/max（模型支持时）
 * @param {boolean} [params.webSearch=false] - auto_web_search
 * @returns {Promise<{status:boolean, response:Object|null, account:Object|null, error?:Error}>}
 */
const sendZaiChatRequest = async ({ model, messages, prompt, thinking = true, reasoningEffort, webSearch = false }) => {
    await pool.ready()

    if (wafBreaker.isBlocked()) {
        const error = new Error('z.ai 上游 WAF 拦截中（IP 级冷却），请稍后重试')
        error.status = 503
        error.code = 'ZAI_WAF_BLOCK'
        error.retryAfter = Math.ceil((wafBreaker.blockedUntil - Date.now()) / 1000)
        return { status: false, response: null, account: null, error }
    }

    if (pool.getAllAccounts().length === 0) {
        const error = new Error('z.ai 账号池为空，请先在管理面板导入账号 token')
        error.status = 503
        error.code = 'ZAI_NO_ACCOUNT'
        return { status: false, response: null, account: null, error }
    }

    // —— 优先走会话浏览器（oracle，页面原生发送）——
    // 网页前端发送消息，oracle 读取响应；账号选择和切换与完整聊天共用串行锁。
    // 已绑定浏览器的请求失败时明确返回错误，避免再次进入另一条长等待链路。
    if (await oracle.isAlive()) {
        let oracleAccount = null
        try {
            // 思考级别映射：off（关闭）/ high（默认开启）/ max（显式要求）
            const thinkingLevel = thinking === false
                ? 'off'
                : (['high', 'max'].includes(reasoningEffort) ? reasoningEffort : 'high')
            const result = await oracle.chatViaPage({
                pool,
                model,
                messages,
                thinkingLevel
            })
            oracleAccount = result.account
            const stream = result.stream
            stream.once('end', () => {
                wafBreaker.recordSuccess()
                logger.network('z.ai 响应流读取完成（oracle 浏览器通道）', 'ZAI', {
                    model,
                    messageCount: Array.isArray(messages) ? messages.length : 0
                })
            })
            stream.once('error', error => {
                logger.warn(`z.ai 浏览器聊天失败: ${error.message}`, 'ZAI')
                if (error.code === 'ZAI_CAPTCHA_CHALLENGED') pool.recordSecurityChallenge(oracleAccount.email)
                oracle.markCurrentAccountUnhealthy()
            })
            logger.info('z.ai 浏览器聊天已排队并开始处理', 'ZAI')
            return { status: true, response: stream, account: oracleAccount, transport: 'browser' }
        } catch (error) {
            logger.warn(`oracle 通道失败: ${error.message}`, 'ZAI')
            // 账号级失败上报：token 失效/验证码拦截 → 记入池统计并立即轮换
            const failedEmail = oracleAccount?.email || null
            if (failedEmail) {
                if (error.status === 401) {
                    pool.recordError(failedEmail, 401, AccountRotator.ERROR_TYPES.TOKEN_INVALID)
                } else if (error.code === 'ZAI_CAPTCHA_FAILED' || error.code === 'ZAI_CAPTCHA_CHALLENGED') {
                    pool.recordSecurityChallenge(failedEmail)
                }
            }
            oracle.markCurrentAccountUnhealthy()
            return { status: false, response: null, account: oracleAccount, error }
        }
    }

    const maxRetries = Math.max(0, parseInt(config.chatRetryCount, 10) || 0)
    const backoffMs = Math.max(0, parseInt(config.chatRetryBackoffMs, 10) || 0)
    // 账号轮换上限：池大小（每个账号最多试一次），封顶 3 避免大池风暴
    const accountAttempts = Math.min(pool.getAllAccounts().length, 3)

    let lastError = null
    for (let accountIndex = 0; accountIndex < accountAttempts; accountIndex++) {
        const account = pool.getAccount()
        if (!account || !account.token) {
            lastError = lastError || new Error('z.ai 无可用账号')
            break
        }

        // userId 缓存在账号对象上，避免每次请求解析 JWT
        if (!account.userId) {
            const decoded = decodeZaiJwt(account.token)
            if (!decoded?.userId) {
                pool.recordError(account.email, 'jwt_parse_failed', AccountRotator.ERROR_TYPES.TOKEN_INVALID)
                lastError = new Error(`账号 ${account.email} 的 JWT 解析失败`)
                continue
            }
            account.userId = decoded.userId
        }

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                const signedRequest = buildSignedRequest({ token: account.token, userId: account.userId, prompt })
                const query = signedRequest.query
                const chatId = crypto.randomUUID()
                const features = {
                    flags: [],
                    image_generation: false,
                    web_search: false,
                    auto_web_search: false,
                    preview_mode: false,
                    vlm_tools_enable: false,
                    vlm_web_search_enable: false,
                    vlm_website_mode: false,
                    enable_thinking: thinking !== false
                }
                if (webSearch) features.auto_web_search = true
                if (reasoningEffort && ['high', 'max'].includes(reasoningEffort)) {
                    features.reasoning_effort = reasoningEffort
                    features.enable_thinking = true
                }

                // 出口与绑定浏览器保持一致：配置了 PROXY_URL 则聊天请求同样走代理
                const proxyAgent = getProxyAgent()
                const response = await axios.post(
                    `${getZaiBaseUrl()}/api/v2/chat/completions?${query}`,
                    {
                        model,
                        chat_id: chatId,
                        messages,
                        signature_prompt: prompt,
                        stream: true,
                        params: {},
                        extra: {},
                        features,
                        variables: {
                            '{{USER_NAME}}': account.display_name || 'user',
                            '{{USER_LOCATION}}': 'Unknown',
                            '{{CURRENT_DATETIME}}': formatNow('datetime'),
                            '{{CURRENT_DATE}}': formatNow('date'),
                            '{{CURRENT_TIME}}': formatNow('time'),
                            '{{CURRENT_WEEKDAY}}': formatNow('weekday'),
                            '{{CURRENT_TIMEZONE}}': Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
                            '{{USER_LANGUAGE}}': 'zh-CN'
                        },
                        current_user_message_parent_id: null,
                        background_tasks: { title_generation: false, tags_generation: false }
                    },
                    {
                        responseType: 'stream',
                        timeout: 10 * 60 * 1000,
                        validateStatus: () => true,
                        ...(proxyAgent && { httpsAgent: proxyAgent, proxy: false }),
                        headers: {
                            'authorization': `Bearer ${account.token}`,
                            'user-agent': ZAI_USER_AGENT,
                            'content-type': 'application/json',
                            'accept': 'text/event-stream',
                            'origin': getZaiBaseUrl(),
                            'referer': `${getZaiBaseUrl()}/`,
                            'x-fe-version': getZaiFeVersion(),
                            'x-signature': signedRequest.signature,
                            'x-region': 'overseas'
                        }
                    }
                )

                if (response.status === 200) {
                    wafBreaker.recordSuccess()
                    pool.recordSuccess(account.email)
                    logger.network('z.ai 聊天请求成功', 'ZAI', {
                        model, account: account.email, chatId,
                        messageCount: Array.isArray(messages) ? messages.length : 0
                    })
                    return { status: true, response: response.data, account }
                }

                const bodyText = await readErrorBody(response)

                if (isWafBlockBody(response.status, bodyText)) {
                    wafBreaker.recordBlock()
                    const error = new Error('z.ai 上游 WAF 拦截（IP 级），已进入熔断冷却')
                    error.status = 503
                    error.code = 'ZAI_WAF_BLOCK'
                    return { status: false, response: null, account, error }
                }

                wafBreaker.recordSuccess()

                if (response.status === 401) {
                    pool.recordError(account.email, 401, AccountRotator.ERROR_TYPES.TOKEN_INVALID)
                    logger.error(`z.ai 账号 ${account.email} token 失效 (401)，轮换下一账号`, 'ZAI')
                    lastError = new Error(`账号 ${account.email} token 失效，请在管理面板更新`)
                    lastError.status = 401
                    attempt = maxRetries // 跳出传输重试，换账号
                    break
                }

                if (response.status === 429) {
                    pool.recordError(account.email, 429, AccountRotator.ERROR_TYPES.RATE_LIMIT)
                    lastError = new Error('z.ai 上游限流 (429)')
                    lastError.status = 429
                    break
                }

                pool.recordError(account.email, response.status, AccountRotator.classifyErrorCode(response.status))
                lastError = new Error(`z.ai 上游错误 (HTTP ${response.status}): ${bodyText.slice(0, 200)}`)
                lastError.status = response.status >= 500 ? 502 : response.status
                break
            } catch (error) {
                // axios 网络层异常（无 response）
                lastError = error
                const isTransport = !error.response && AccountRotator.classifyErrorCode(error.code) === AccountRotator.ERROR_TYPES.TRANSPORT
                if (isTransport) {
                    pool.recordFailure(account.email, error.code, AccountRotator.ERROR_TYPES.TRANSPORT)
                    if (attempt < maxRetries) {
                        logger.warn(`z.ai 传输错误 (尝试 ${attempt + 1}/${maxRetries + 1}): ${error.message}`, 'ZAI')
                        if (backoffMs > 0) await delay(backoffMs)
                        continue
                    }
                } else {
                    pool.recordError(account.email, error.code)
                }
                break
            }
        }
    }

    logger.error(`z.ai 请求失败: ${lastError?.message || 'unknown'}`, 'ZAI')
    return { status: false, response: null, account: null, error: lastError }
}

module.exports = {
    sendZaiChatRequest,
    wafBreaker
}





const axios = require('axios')
const crypto = require('crypto')
const accountManager = require('./account.js')
const AccountRotator = require('./account-rotator')
const config = require('../config/index.js')
const { logger } = require('./logger')
const { getSsxmodItna, getSsxmodItna2 } = require('./ssxmod-manager')
const { buildQwenCookie, buildQwenAuthHeaders, qwenUaHeaders, QWEN_FE_VERSION } = require('./qwen-headers')
const { getProxyAgent, getChatBaseUrl, applyProxyToAxiosConfig } = require('./proxy-helper')
const { generateUUID, getTimezoneHeader } = require('./tools.js')

// 传输层（非 HTTP）错误码 — 这些重试的, HTTP 响应不重试
const RETRYABLE_ERROR_CODES = new Set([
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ECONNABORTED',
    'EAI_AGAIN'
])

const isRetryableNetworkError = (error) => {
    if (!error) return false
    // 已收到 HTTP 响应 = 上游回包了, 不是传输问题
    if (error.response) return false
    if (error.code && RETRYABLE_ERROR_CODES.has(error.code)) return true
    if (typeof error.message === 'string' && error.message.includes('socket hang up')) return true
    return false
}

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// Bind one local browser conversation to one upstream chat.
// The in-memory map is only a hot cache; the store keeps the binding across restarts.
const upstreamSessionStore = require('./upstream-session-store')
const upstreamChatSessions = new Map()
const upstreamChatCreationPromises = new Map()
const UPSTREAM_CHAT_SESSION_TTL_MS = upstreamSessionStore.SESSION_TTL_MS
const UPSTREAM_CHAT_SESSION_LIMIT = upstreamSessionStore.SESSION_LIMIT

const normalizeConversationId = value => {
    const normalized = String(value || '').trim()
    return normalized.length >= 1 && normalized.length <= 200 ? normalized : ''
}

const accountIdentity = (account, token) => {
    const identity = account?.email || token || 'anonymous'
    return crypto.createHash('sha256').update(String(identity)).digest('hex').slice(0, 24)
}

const upstreamSessionKey = (conversationId, account, token, model, chatType) => [
    accountIdentity(account, token),
    String(model || '').trim(),
    String(chatType || 't2t').trim(),
    conversationId
].join(':')

const pruneUpstreamChatSessions = () => {
    const now = Date.now()
    for (const [key, session] of upstreamChatSessions) {
        if (now - session.lastUsedAt > UPSTREAM_CHAT_SESSION_TTL_MS) upstreamChatSessions.delete(key)
    }
    while (upstreamChatSessions.size > UPSTREAM_CHAT_SESSION_LIMIT) {
        const oldestKey = [...upstreamChatSessions.entries()]
            .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0]?.[0]
        if (!oldestKey) break
        upstreamChatSessions.delete(oldestKey)
    }
}

const persistSession = (key, session) => upstreamSessionStore.set(key, session).catch(error => {
    logger.warn(`Failed to persist upstream chat binding: ${error.message}`, 'CHAT')
})

const findStoredSession = async key => {
    const cached = upstreamChatSessions.get(key)
    if (cached) return cached
    const stored = await upstreamSessionStore.get(key)
    if (stored) {
        upstreamChatSessions.set(key, stored)
        pruneUpstreamChatSessions()
    }
    return stored
}

const extractSessionIdentifiers = value => {
    const result = { parentId: null, responseId: null }
    const visited = new Set()
    const visit = node => {
        if (!node || typeof node !== 'object' || visited.has(node)) return
        visited.add(node)
        if (!result.responseId) {
            const responseId = node.response_id ?? node.responseId
            if (responseId !== undefined && responseId !== null && String(responseId).trim()) result.responseId = String(responseId).trim()
        }
        if (!result.parentId) {
            const parentId = node.parent_id ?? node.parentId
            if (parentId !== undefined && parentId !== null && String(parentId).trim()) result.parentId = String(parentId).trim()
        }
        if (Array.isArray(node)) node.forEach(visit)
        else Object.values(node).forEach(visit)
    }
    visit(value)
    return result
}

const markUpstreamSessionSeeded = async (session) => {
    if (!session?.key) return
    const current = upstreamChatSessions.get(session.key)
    if (!current || current.chatId !== session.chatId || current.seeded === true) return
    current.seeded = true
    current.lastUsedAt = Date.now()
    await persistSession(session.key, current)
    logger.network('Marked upstream chat as seeded', 'CHAT', {
        chatId: session.chatId,
        conversationId: session.conversationId || null
    })
}

const createSessionRecorder = (session) => {
    if (!session?.key) return null
    return payload => {
        const identifiers = extractSessionIdentifiers(payload)
        if (!identifiers.parentId && !identifiers.responseId) return
        const current = upstreamChatSessions.get(session.key)
        if (!current || current.chatId !== session.chatId) return
        const nextParentId = identifiers.parentId || identifiers.responseId || current.parentId || current.responseId || null
        const nextResponseId = identifiers.responseId || current.responseId || null
        if (current.parentId === nextParentId && current.responseId === nextResponseId) return
        current.parentId = nextParentId
        current.responseId = nextResponseId
        current.lastUsedAt = Date.now()
        void persistSession(session.key, current)
    }
}

const resolveUpstreamChatSession = async ({ currentToken, model, account, chatType, conversationId, requestId }) => {
    const normalizedConversationId = normalizeConversationId(conversationId)
    // Clients without a local conversation ID keep stateless behavior for compatibility.
    if (!normalizedConversationId) {
        const chatId = await generateChatID(currentToken, model, account, chatType)
        if (!chatId) {
            const error = new Error('Upstream chat session creation failed; request aborted')
            error.status = 503
            error.code = 'UPSTREAM_CHAT_ID_UNAVAILABLE'
            throw error
        }
        return { chatId, reused: false, conversationId: '', key: '', parentId: null, responseId: null, recordPayload: null }
    }

    const key = upstreamSessionKey(normalizedConversationId, account, currentToken, model, chatType)
    const existing = await findStoredSession(key)
    if (existing) {
        existing.lastUsedAt = Date.now()
        upstreamChatSessions.set(key, existing)
        // Keep the durable TTL in sync with active use; otherwise a long-lived
        // local conversation can be evicted after a restart even while active.
        await persistSession(key, existing)
        logger.network('Reusing local conversation upstream chat_id', 'CHAT', {
            requestId, model, chatType, conversationId: normalizedConversationId,
            chatId: existing.chatId,
            parentId: existing.parentId || existing.responseId || null,
            seeded: existing.seeded === true
        })
        return {
            chatId: existing.chatId,
            // Only a session whose initial history request reached upstream can
            // use latest-message-only mode. A persisted chat_id from an
            // interrupted first request must be seeded again.
            reused: existing.seeded === true,
            conversationId: normalizedConversationId,
            key,
            parentId: existing.parentId || existing.responseId || null,
            responseId: existing.responseId || null,
            seeded: existing.seeded === true,
            recordPayload: createSessionRecorder({ key, chatId: existing.chatId, conversationId: normalizedConversationId })
        }
    }

    let creation = upstreamChatCreationPromises.get(key)
    if (!creation) {
        creation = generateChatID(currentToken, model, account, chatType)
        upstreamChatCreationPromises.set(key, creation)
    }

    try {
        const chatId = await creation
        if (!chatId) {
            const error = new Error('Upstream chat session creation failed; request aborted')
            error.status = 503
            error.code = 'UPSTREAM_CHAT_ID_UNAVAILABLE'
            throw error
        }
        // Do not treat a freshly allocated chat_id as initialized. It only
        // becomes reusable after the first completion returns HTTP 200.
        const session = { chatId, createdAt: Date.now(), lastUsedAt: Date.now(), parentId: null, responseId: null, seeded: false }
        upstreamChatSessions.set(key, session)
        pruneUpstreamChatSessions()
        await persistSession(key, session)
        logger.network('Created upstream chat_id for local conversation', 'CHAT', { requestId, model, chatType, conversationId: normalizedConversationId, chatId })
        return {
            chatId,
            reused: false,
            conversationId: normalizedConversationId,
            key,
            parentId: null,
            responseId: null,
            seeded: false,
            recordPayload: createSessionRecorder({ key, chatId, conversationId: normalizedConversationId })
        }
    } finally {
        upstreamChatCreationPromises.delete(key)
    }
}

/**
 * 发送聊天请求
 * @param {Object} body - 请求体
 * @returns {Promise<Object>} 响应结果
 */
const sendChatRequest = async (body) => {
    // 获取可用的账户（包含 proxy 等完整字段）
    const currentAccount = accountManager.getAccount()
    const currentToken = currentAccount ? currentAccount.token : null

    if (!currentToken) {
        logger.error('无法获取有效的访问令牌', 'TOKEN')
        return {
            status: false,
            response: null
        }
    }

    // qwen 新鉴权依赖 15 分钟的 access_token 与阿里云 WAF cookie（acw_tc / ssxmod 同样约 15 分钟），
    // 由 keeper 常驻页面按需供应；拿不到就退回旧路径，绝不阻断请求。
    if (currentAccount?.email) {
        try {
            await require('../providers/qwen/keeper').ensureCredentials(currentAccount)
        } catch (_) {}
    }

    const chatBaseUrl = getChatBaseUrl()
    const proxyAgent = getProxyAgent(currentAccount)

    // 构建请求配置（与通义千问 React Web 客户端完全一致，对齐 FE 0.2.81）
    const requestConfig = {
        headers: {
            ...qwenUaHeaders(),
            'referer': `${chatBaseUrl}/`,
            'accept-language': 'zh-CN,zh;q=0.9',
            'content-type': 'application/json',
            'accept': 'application/json',
            'accept-encoding': 'gzip, deflate, br, zstd',
            // WAF 客户端标识头（必须与线上 React Web 客户端一致）
            ...buildQwenAuthHeaders(currentAccount, currentToken),
            'timezone': getTimezoneHeader(),
            'x-request-id': generateUUID(),
            'connection': 'keep-alive',
            // Cookie：有真实 cookie 罐（绑定窗口抓取）时用罐，否则退回自造 ssxmod + token。
            // 鉴权优先走 Authorization（见 buildQwenAuthHeaders）。
            'cookie': buildQwenCookie(currentAccount, currentToken),
            'host': chatBaseUrl.replace('https://', ''),
            'origin': chatBaseUrl,
            'sec-fetch-dest': 'empty',
            'sec-fetch-mode': 'cors',
            'sec-fetch-site': 'same-origin',
            'x-accel-buffering': 'no',
        },
        responseType: 'stream', // Always use streaming (upstream doesn't support stream=false)
        timeout: 10 * 60 * 1000, // Max/thinking models may exceed 60s before answer
    }

    // 添加代理配置
    if (proxyAgent) {
        requestConfig.httpsAgent = proxyAgent
        requestConfig.proxy = false // 禁用axios默认代理，使用httpsAgent
    } else {
        // 直连（账号代理为空或 direct 哨兵）：必须显式关闭 axios 的环境变量代理回退，
        // 否则进程继承的 http_proxy/https_proxy 会静默劫持请求，"直连"形同虚设
        requestConfig.proxy = false
    }

    const chatType = body.chat_type || body.messages?.[0]?.chat_type || 't2t'
    const requestId = requestConfig.headers['x-request-id']
    const conversationId = body.conversation_id
    const upstreamSession = await resolveUpstreamChatSession({
        currentToken,
        model: body.model,
        account: currentAccount,
        chatType,
        conversationId,
        requestId
    })
    const chat_id = upstreamSession.chatId
    // resolveUpstreamChatSession throws before this point when chat_id cannot be created.
    requestConfig.headers.referer = `${chatBaseUrl}/c/${chat_id}`
    const url = `${chatBaseUrl}/api/v2/chat/completions?chat_id=${encodeURIComponent(chat_id)}`
    // Local conversation metadata and the seed/latest helper messages must never be
    // forwarded upstream as private extension fields.
    const {
        conversation_id: _conversationId,
        __qwen_seed_message: seedMessage,
        __qwen_latest_message: latestMessage,
        ...upstreamBody
    } = body
    const baseMessage = Array.isArray(upstreamBody.messages) ? upstreamBody.messages[0] : null
    const selectedMessage = upstreamSession.reused ? (latestMessage || baseMessage) : (seedMessage || baseMessage)
    if (selectedMessage && baseMessage) {
        upstreamBody.messages = [{ ...baseMessage, ...selectedMessage }]
    }
    const parentId = upstreamSession.parentId || body.parent_id || body.parentId || null
    const payload = {
        ...upstreamBody,
        stream: true,
        chat_id,
        chatId: chat_id
    }
    // Do not send null parent identifiers. Some upstream deployments interpret
    // an explicit null as a reset/default session request; omit them on the first
    // turn and include them only after the upstream has actually returned one.
    if (parentId) {
        payload.parent_id = parentId
        payload.parentId = parentId
    }

    const maxRetries = Math.max(0, parseInt(config.chatRetryCount, 10) || 0)
    const backoffMs = Math.max(0, parseInt(config.chatRetryBackoffMs, 10) || 0)
    const totalAttempts = maxRetries + 1

    let lastError = null
    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        try {
            if (attempt === 1) {
                const messages = Array.isArray(body.messages) ? body.messages : []
                const promptCharacters = messages.reduce((total, message) => {
                    const content = message?.content
                    if (typeof content === 'string') return total + content.length
                    if (!Array.isArray(content)) return total

                    return total + content.reduce((sum, item) => {
                        if (typeof item === 'string') return sum + item.length
                        return sum + String(item?.text || item?.content || '').length
                    }, 0)
                }, 0)

                logger.network('发送聊天请求', 'REQUEST', {
                    model: body.model || null,
                    chatType,
                    messageCount: messages.length,
                    promptCharacters,
                    temperature: body.temperature ?? null,
                    requestedStream: body.stream === true,
                    requestId,
                    localConversationId: normalizeConversationId(conversationId) || null,
                    upstreamChatId: chat_id,
                    upstreamChatReused: upstreamSession.reused
                })
            }
            const response = await axios.post(url, payload, requestConfig)
            if (response.status === 200) {
                // The request has reached the upstream completion endpoint.
                // Mark the mapping initialized before returning the stream so
                // a later local turn can safely send only its latest message.
                await markUpstreamSessionSeeded(upstreamSession)
                // 上游接受请求——记录一次成功（清除 warn 指示并累计健康计数）
                if (currentAccount?.email) {
                    accountManager.recordAccountSuccess(currentAccount.email)
                }
                // 返回 currentAccount——调用方在消费完 stream 后据此累计 stats
                // 注意：当前实现单次尝试都用同一个 currentAccount（不轮换），
                // 如果未来 retry 切换账号，需要在切换处更新 currentAccount 引用
                return {
                    currentToken,
                    currentAccount,
                    status: true,
                    response: response.data,
                    upstreamSession
                }
            }
            // 非 200 但是没抛——退出循环, 走下面错误分类
            lastError = new Error(`Unexpected status ${response.status}`)
            lastError.response = { status: response.status }
            break
        } catch (error) {
            lastError = error
            // An upstream chat can expire independently of the local browser
            // conversation. Drop only that binding so the next request can
            // create a replacement instead of failing forever.
            const upstreamStatus = error.response?.status
            if ([400, 404, 410].includes(upstreamStatus) && upstreamSession.key) {
                upstreamChatSessions.delete(upstreamSession.key)
                void upstreamSessionStore.remove(upstreamSession.key)
                logger.warn(`Invalidated stale upstream chat binding (status=${upstreamStatus})`, 'CHAT')
            }
            if (isRetryableNetworkError(error) && attempt < totalAttempts) {
                logger.warn(
                    `聊天请求传输错误 (尝试 ${attempt}/${totalAttempts}, code=${error.code || 'unknown'}): ${error.message}`,
                    'REQUEST'
                )
                if (backoffMs > 0) {
                    await delay(backoffMs)
                }
                continue
            }
            // 不可重试 (有 HTTP 响应) 或重试已耗尽 — 退出
            break
        }
    }

    // 所有尝试失败 — 分类错误
    if (lastError && currentAccount?.email) {
        const hadHttpResponse = !!lastError.response
        if (!hadHttpResponse && isRetryableNetworkError(lastError)) {
            // 传输层失败耗尽重试——记 failure，累计可触发 cooldown（PR #112 语义）
            logger.error(
                `聊天请求传输失败 (已尝试 ${totalAttempts} 次): ${lastError.message}`,
                'REQUEST'
            )
            logger.info(
                `账户 ${currentAccount.email} 标记失败 (传输错误, 累计接近 cooldown)`,
                'ACCOUNT',
                '⏳'
            )
            accountManager.recordAccountFailure(currentAccount.email, lastError.code, AccountRotator.ERROR_TYPES.TRANSPORT)
        } else {
            // HTTP 4xx/5xx (上游主动拒绝) — 按类型记录，不影响 cooldown
            const status = lastError.response?.status
            logger.error('发送聊天请求失败', 'REQUEST', '', lastError.message)
            const errorType = AccountRotator.classifyErrorCode(status)
            accountManager.recordAccountError(currentAccount.email, status, errorType)
            // 401 → 令牌失效：后台自动调度一次刷新（去抖），成功后自动恢复选取
            if (errorType === AccountRotator.ERROR_TYPES.TOKEN_INVALID) {
                accountManager.scheduleTokenRefresh(currentAccount.email, `http_${status}`)
            }
        }
    } else if (lastError) {
        logger.error('发送聊天请求失败', 'REQUEST', '', lastError.message)
    }

    return {
        status: false,
        response: null
    }
}

/**
 * 生成chat_id
 * @param {string} currentToken
 * @param {string} model
 * @param {Object} [account] - 当前账户对象（用于解析账号级代理）
 * @returns {Promise<string|null>} 返回生成的chat_id，如果失败则返回null
 */
const generateChatID = async (currentToken, model, account, chatType = 't2t') => {
    try {
        // 建会话同样走新鉴权：确保凭据新鲜（缓存命中时几乎零开销）
        if (account?.email) {
            try {
                await require('../providers/qwen/keeper').ensureCredentials(account)
            } catch (_) {}
        }
        const chatBaseUrl = getChatBaseUrl()
        const proxyAgent = getProxyAgent(account)

        const requestConfig = {
            headers: {
                ...qwenUaHeaders(),
                'referer': `${chatBaseUrl}/c/new-chat`,
                'accept-language': 'zh-CN,zh;q=0.9',
                'content-type': 'application/json',
                'accept': 'application/json, text/plain, */*',
                'accept-encoding': 'gzip, deflate, br, zstd',
                // WAF 客户端标识头
                ...buildQwenAuthHeaders(account, currentToken),
                'timezone': getTimezoneHeader(),
                'x-request-id': generateUUID(),
                'connection': 'keep-alive',
                // Cookie：优先真实罐（见 buildQwenCookie 注释）
                'cookie': buildQwenCookie(account, currentToken),
                'host': chatBaseUrl.replace('https://', ''),
                'origin': chatBaseUrl,
                'sec-fetch-dest': 'empty',
                'sec-fetch-mode': 'cors',
                'sec-fetch-site': 'same-origin',
            }
        }

        // 添加代理配置
        if (proxyAgent) {
            requestConfig.httpsAgent = proxyAgent
            requestConfig.proxy = false
        } else {
            // 同上：直连时必须显式关闭 axios 的环境变量代理回退
            requestConfig.proxy = false
        }

        // 对齐 chat.qwen.ai FE 0.2.81：chatId/project_id + normal 模式
        const response_data = await axios.post(`${chatBaseUrl}/api/v2/chats/new`, {
            chatId: '',
            models: [model],
            project_id: '',
            timestamp: Date.now(),
            chat_type: chatType || 't2t',
            chat_mode: 'normal'
        }, requestConfig)

        const newChatId = response_data.data?.data?.id || null
        if (!newChatId) {
            // 上游可能回 200 但 body 里没有 id（如 success:false / code:unauthorized）。
            // 不记这条的话，失败会表现为"没有日志的建会话失败"，无法定位是哪个账号。
            let brief = ''
            try { brief = JSON.stringify(response_data.data).slice(0, 200) } catch (_) {}
            logger.warn(`建会话未返回 chat_id（账号 ${account?.email || '未知'}）: ${brief}`, 'CHAT')
        }
        return newChatId

    } catch (error) {
        // 带上账号邮箱：多账号轮询时，只有这样才能定位是哪个账号建会话失败
        logger.error(`生成chat_id失败（账号 ${account?.email || '未知'}）`, 'CHAT', '', error.message)
        return null
    }
}

module.exports = {
    sendChatRequest,
    generateChatID
}
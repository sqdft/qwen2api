const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const pool = require('./pool.js')
const { logger } = require('../../utils/logger')
const { buildToolSystemPrompt, foldToolMessages, createToolCallStreamParser } = require('../../utils/tool-prompt.js')
const { combineSignals } = require('../../utils/abort.js')
const usageLedger = require('../../utils/usage-ledger.js')
const { getRequestModel } = require('../../utils/request-context.js')

const BASE_URL = String(process.env.KIMI_API_BASE || 'https://www.kimi.com').replace(/\/$/, '')
const CHAT_PATH = '/apiv2/kimi.gateway.chat.v1.ChatService/Chat'
const REFRESH_PATH = '/api/auth/token/refresh'
const SCENARIO = 'SCENARIO_K2D5'
const IDENTITY_FILE = path.join(__dirname, '../../../data/kimi-client-identity.json')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sessionId = String(Math.floor(1700000000000000000 + Math.random() * 99999999999999999))
let deviceId = ''
let requestChain = Promise.resolve()
let lastRequestAt = 0
const getDeviceId = () => {
    if (deviceId) return deviceId
    try { const data = JSON.parse(fs.readFileSync(IDENTITY_FILE, 'utf8')); if (/^\d{16,}$/.test(data.device_id)) deviceId = data.device_id } catch (_) {}
    if (!deviceId) {
        deviceId = String(Math.floor(7000000000000000000 + Math.random() * 999999999999999999))
        try { fs.mkdirSync(path.dirname(IDENTITY_FILE), { recursive: true }); fs.writeFileSync(IDENTITY_FILE, JSON.stringify({ device_id: deviceId, created_at: Date.now() }), { mode: 0o600 }) } catch (_) {}
    }
    return deviceId
}
const parseJwt = token => { try { const part = String(token).split('.')[1]; return part ? JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) : null } catch (_) { return null } }
const isAccessJwt = token => { const payload = parseJwt(token); return Boolean(payload && payload.typ === 'access') }
const headers = token => ({
    Accept: '*/*', 'Accept-Encoding': 'gzip, deflate, br', 'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache', Pragma: 'no-cache', Origin: 'https://www.kimi.com', Referer: 'https://www.kimi.com/',
    'R-Timezone': 'Asia/Shanghai', 'X-Msh-Device-Id': getDeviceId(), 'X-Msh-Session-Id': sessionId,
    'X-Msh-Platform': 'web', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Authorization: `Bearer ${token}`
})
const withRateLimit = task => { const run = requestChain.then(async () => { const wait = Math.max(lastRequestAt + 700 - Date.now(), 0); if (wait) await sleep(wait); lastRequestAt = Date.now(); return task() }); requestChain = run.catch(() => {}); return run }
const http = async (url, options = {}) => {
    const { signal: externalSignal, ...rest } = options
    const signal = combineSignals(AbortSignal.timeout(Number(process.env.KIMI_TIMEOUT_MS || 120000)), externalSignal)
    return withRateLimit(() => fetch(url, { ...rest, signal }))
}

async function getAccessToken(account, forceRefresh = false) {
    const cachedPayload = parseJwt(account.accessToken)
    if (!forceRefresh && account.accessToken && cachedPayload?.exp && cachedPayload.exp * 1000 > Date.now() + 60_000) return account.accessToken
    if (!forceRefresh && account.accessToken && !cachedPayload && isAccessJwt(account.accessToken)) return account.accessToken
    if (!forceRefresh && !account.accessToken && isAccessJwt(account.refreshToken)) return account.refreshToken
    const response = await http(`${BASE_URL}${REFRESH_PATH}`, { method: 'GET', headers: headers(account.refreshToken) })
    if (!response.ok) throw Object.assign(new Error(`Kimi token refresh failed: ${response.status}`), { status: response.status, retryable: response.status >= 500 || response.status === 429 })
    const data = await response.json()
    const accessToken = data.access_token || data.token
    if (!accessToken) throw Object.assign(new Error('Kimi token refresh response did not include an access token'), { status: 502 })
    const payload = parseJwt(accessToken)
    pool.updateAccessToken(account.id, accessToken, payload?.exp ? payload.exp * 1000 : 0)
    return accessToken
}

const textOf = content => {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.map(item => typeof item === 'string' ? item : item?.type === 'text' ? item.text || '' : '').filter(Boolean).join('\n')
    return content == null ? '' : String(content)
}
const formatMessages = messages => (Array.isArray(messages) ? messages : []).map(message => {
    const role = message?.role || 'user'; const text = textOf(message?.content).trim(); if (!text) return ''
    return `${role === 'tool' ? 'user' : role}:${role === 'tool' ? `[TOOL_RESULT for ${message.tool_call_id || ''}] ${text}` : text}`
}).filter(Boolean).join('\n')

/** tool_choice 是否要求至少一次工具调用（与 qwen 链路一致：required 或指定函数名） */
const requiresToolCall = toolChoice => Boolean(toolChoice === 'required'
    || (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name))

/** tool_choice=required 重试时追加的强约束提示（与 qwen 链路同文案） */
const buildRequiredRetryHint = toolChoice => {
    if (toolChoice && typeof toolChoice === 'object' && toolChoice.function?.name) {
        return `You did not call any tool in your previous reply. You MUST now call the tool \`${toolChoice.function.name}\` using the <tool_call>...</tool_call> format and nothing else.`
    }
    return 'You did not call any tool in your previous reply. You MUST now call exactly one tool using the <tool_call>...</tool_call> format and nothing else.'
}
const encodeFrame = payload => { const body = Buffer.from(JSON.stringify(payload)); const frame = Buffer.allocUnsafe(5 + body.length); frame[0] = 0; frame.writeUInt32BE(body.length, 1); body.copy(frame, 5); return frame }
/** 上游 Connect 帧错误的结构化提取：code / debug.reason / paywall（会员墙判定依据） */
const upstreamErrorMeta = payload => {
    const detail = (Array.isArray(payload?.details) ? payload.details : []).find(item => item?.debug) || {}
    const debug = detail.debug || {}
    return { upstreamCode: String(payload?.code || ''), upstreamReason: String(debug.reason || ''), paywall: debug.paywall || null }
}
const upstreamErrorMessage = payload => {
    const detail = (Array.isArray(payload?.details) ? payload.details : []).find(item => item?.debug) || {}
    const localized = detail.debug?.localizedMessage?.message || ''
    const meta = upstreamErrorMeta(payload)
    return localized || payload?.message || [meta.upstreamCode, meta.upstreamReason].filter(Boolean).join(' / ') || JSON.stringify(payload)
}
const parseFrames = async function* (body) {
    let buffer = Buffer.alloc(0)
    for await (const chunk of body) {
        buffer = Buffer.concat([buffer, Buffer.from(chunk)])
        while (buffer.length >= 5) {
            const length = buffer.readUInt32BE(1); if (buffer.length < length + 5) break
            const flag = buffer[0]; const payload = buffer.subarray(5, length + 5); buffer = buffer.subarray(length + 5)
            if (flag & 0x80) continue
            try {
                const event = JSON.parse(payload.toString('utf8').trim())
                if (event.error) throw Object.assign(new Error(upstreamErrorMessage(event.error)), { status: 502, ...upstreamErrorMeta(event.error) })
                yield event
            } catch (error) { if (error.status) throw error }
        }
    }
}
const deltaFromEvent = event => {
    if (event?.heartbeat) return {}
    const mask = event?.mask || ''
    const thinking = event?.block?.think?.content
    if (mask.includes('block.think') && thinking != null) return { reasoning: String(thinking) }
    const content = event?.block?.text?.content
    if (content != null) return { content: String(content) }
    return {}
}

async function requestOnce(account, body, onDelta, forceRefresh = false, externalSignal = null) {
    const token = await getAccessToken(account, forceRefresh)
    const response = await http(`${BASE_URL}${CHAT_PATH}`, { method: 'POST', headers: { ...headers(token), 'Content-Type': 'application/connect+json' }, body: encodeFrame(body), signal: externalSignal })
    if (response.status === 401 && !forceRefresh) return requestOnce(account, body, onDelta, true, externalSignal)
    if (!response.ok) {
        const errorText = await response.text().catch(() => '')
        const error = new Error(`Kimi upstream error ${response.status}${errorText ? `: ${errorText.slice(0, 160)}` : ''}`)
        error.status = response.status; error.retryable = response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500
        throw error
    }
    let content = ''; let reasoning = ''; let remoteChatId = ''
    for await (const event of parseFrames(response.body)) {
        if (event?.chat?.id) remoteChatId = event.chat.id
        const delta = deltaFromEvent(event)
        if (delta.content) { content += delta.content; onDelta?.({ type: 'content', text: delta.content }) }
        if (delta.reasoning) { reasoning += delta.reasoning; onDelta?.({ type: 'reasoning', text: delta.reasoning }) }
    }
    return { content, reasoning, remoteChatId }
}

async function complete(rawBody, handlers = {}) {
    const requestedModel = String(rawBody.model || 'kimi-k2.5')
    const catalog = require('./catalog.js')
    const modelSpec = await catalog.getModelForRequest(requestedModel)
    if (!modelSpec) {
        const error = new Error('不支持的 Kimi 模型: ' + requestedModel + '。请先通过 /v1/models 查看该账号实际可用模型')
        error.status = 400
        throw error
    }
    // 会员墙模型：先剔除已被上游判定为「需订阅」的账号，若全部被剔除则直接报错，
    // 不消耗上游请求、也不冷却账号（免费档唯一可用的是 Instant）
    const candidateIds = Array.isArray(modelSpec.accountIds) && modelSpec.accountIds.length ? modelSpec.accountIds : null
    const usableIds = candidateIds ? candidateIds.filter(id => !pool.isModelBlocked(id, modelSpec.key)) : null
    if (candidateIds && !usableIds.length) {
        const error = new Error(`Kimi 模型 ${modelSpec.name || requestedModel} 需要会员订阅，当前账号池中没有可用的订阅账号；免费档请改用 kimi-k2d6（Instant）`)
        error.status = 403
        throw error
    }
    const account = pool.acquire(usableIds)
    if (!account) { const error = new Error('当前没有可用账号支持 Kimi 模型 ' + requestedModel); error.status = 503; throw error }
    const conversationId = rawBody.conversation_id || crypto.randomUUID()
    const model = requestedModel

    // 工具注入（与 qwen/z.ai 链路同方案：提示词注入 + <tool_call> 文本协议解析）
    const hasTools = Array.isArray(rawBody.tools) && rawBody.tools.length > 0
    const preparedMessages = hasTools
        ? [{ role: 'system', content: buildToolSystemPrompt(rawBody.tools, { tool_choice: rawBody.tool_choice }) }, ...foldToolMessages(rawBody.messages)]
        : rawBody.messages
    const promptText = formatMessages(preparedMessages)
    if (!promptText) { pool.release(account, { success: false }); const error = new Error('messages 不能为空'); error.status = 400; throw error }

    const scenario = modelSpec.scenario || SCENARIO
    const buildBody = text => ({
        scenario,
        tools: rawBody.web_search === true ? [{ type: 'TOOL_TYPE_SEARCH', search: {} }] : [],
        message: { role: 'user', blocks: [{ message_id: '', text: { content: text } }], scenario },
        options: { thinking: rawBody.enable_thinking === undefined ? modelSpec.thinking : rawBody.enable_thinking !== false },
        ...(modelSpec.kimiPlusId ? { kimiplusId: modelSpec.kimiPlusId } : {}),
        ...(modelSpec.agentMode ? { agentMode: modelSpec.agentMode } : {})
    })

    const toolParser = hasTools ? createToolCallStreamParser() : null
    const collectedToolCalls = []
    let content = ''
    let rawOutputLength = 0
    let reasoning = ''
    const handleDelta = delta => {
        if (delta.type === 'reasoning') { reasoning += delta.text; handlers.onDelta?.(delta); return }
        rawOutputLength += delta.text.length
        if (!toolParser) {
            content += delta.text
            handlers.onDelta?.(delta)
            return
        }
        const parsed = toolParser.push(delta.text)
        if (parsed.textDelta) { content += parsed.textDelta; handlers.onDelta?.({ type: 'content', text: parsed.textDelta }) }
        for (const call of parsed.completedCalls) { collectedToolCalls.push(call); handlers.onToolCalls?.([call]) }
    }

    let outcome
    try {
        outcome = await requestOnce(account, buildBody(promptText), handleDelta, false, handlers.signal || null)
        // tool_choice=required 强校验：未触发任何工具调用则追加强约束提示重试一次（与 qwen 链路一致）
        if (toolParser && collectedToolCalls.length === 0 && requiresToolCall(rawBody.tool_choice)) {
            logger.warn('tool_choice=required 首次未触发工具调用，追加强约束重试一次', 'KIMI')
            outcome = await requestOnce(account, buildBody(`${promptText}\nsystem:${buildRequiredRetryHint(rawBody.tool_choice)}`), handleDelta, false, handlers.signal || null)
        }
        if (toolParser) {
            const tail = toolParser.flush()
            if (tail.textDelta) { content += tail.textDelta; handlers.onDelta?.({ type: 'content', text: tail.textDelta }) }
            for (const call of tail.completedCalls) { collectedToolCalls.push(call); handlers.onToolCalls?.([call]) }
        }
        const usage = { input: Math.ceil(promptText.length / 4), output: Math.ceil((rawOutputLength + reasoning.length) / 4) }
        pool.release(account, { success: true, usage })
        try {
            usageLedger.record({ model: getRequestModel() || modelSpec?.key || rawBody.model, channel: 'kimi', input: usage.input, output: usage.output, calls: 1 })
        } catch (_) {}
    } catch (error) {
        // 会员墙：上游明确要求升级订阅（paywall.needUpgrade / REASON_SERVER_OVERLOADED_FOR_FREE_USER）。
        // 这是模型权限问题而非账号健康问题，因此只标记「账号 × 模型」不可用、绝不冷却账号——
        // 账号级冷却会连累同一账号下本来可用的免费模型（Instant），也会让报错变成误导性的「稍后重试」。
        const paywall = error?.paywall || {}
        const membershipWall = Boolean(paywall.needUpgrade) || /REASON_SERVER_OVERLOADED_FOR_FREE_USER/.test(String(error?.upstreamReason || ''))
        if (membershipWall) {
            pool.markModelBlocked(account.id, modelSpec.key, '需要 Kimi 会员订阅')
            error.status = 403
            error.message = `Kimi 模型 ${modelSpec.name || requestedModel} 需要会员订阅（上游：${error.upstreamReason || 'REASON_SERVER_OVERLOADED_FOR_FREE_USER'}${paywall.upgradeTo ? `，需升级至 ${paywall.upgradeTo}` : ''}）；免费账号请改用 kimi-k2d6（Instant）`
            pool.release(account, { success: false })
            logger.warn('Kimi 模型需订阅，已标记该账号不可用（不冷却账号）: ' + account.id + ' / ' + modelSpec.key, 'KIMI')
            throw error
        }
        // Kimi 官方免费用户限流：resource_exhausted / REASON_SERVER_OVERLOADED_FOR_FREE_USER
        const freeTierOverload = /resource_exhausted|REASON_SERVER_OVERLOADED|Too many people/i.test(error.message || '')
        if (freeTierOverload) {
            error.status = error.status || 429
            error.message = 'Kimi 免费通道当前繁忙（官方对免费用户限流），请稍后重试；多绑定几个 Kimi 账号可分摊流量，或升级 Kimi 会员获得优先访问'
        }
        // 免费通道限流 5 分钟内不重试（60 秒重试只会继续撞墙）
        pool.markCooldown(account, freeTierOverload ? 5 * 60_000 : (error.status === 429 ? 60_000 : 10_000))
        pool.release(account, { success: false })
        logger.warn('Kimi 账号请求失败，已短暂冷却: ' + account.id + ' (' + (error.message || '').slice(0, 120) + ')', 'KIMI')
        throw error
    }
    return {
        content, reasoning, remoteChatId: outcome.remoteChatId,
        toolCalls: collectedToolCalls,
        finishReason: collectedToolCalls.length > 0 ? 'tool_calls' : 'stop',
        model, conversationId, account
    }
}

module.exports = { complete, parseJwt, formatMessages, requiresToolCall, buildRequiredRetryHint, encodeFrame, parseFrames, deltaFromEvent, upstreamErrorMeta, upstreamErrorMessage, BASE_URL, headers, http, getAccessToken }


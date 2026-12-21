const crypto = require('crypto')
const pool = require('./pool.js')
const { resolveModel } = require('./models.js')
const { signRequest, computeXSignature, computeYy, formEncode } = require('./sign.js')
const { logger } = require('../../utils/logger')
const config = require('../../config')
const { buildToolSystemPrompt, foldToolMessages, createToolCallStreamParser } = require('../../utils/tool-prompt.js')
const { combineSignals } = require('../../utils/abort.js')
const usageLedger = require('../../utils/usage-ledger.js')
const { getRequestModel } = require('../../utils/request-context.js')

// 区域：global = 国际站 agent.minimax.io（请求必须走境外出口代理）；cn = 国内站 agent.minimax.cn（直连）
const REGION = String(process.env.MINIMAX_REGION || 'global').toLowerCase() === 'cn' ? 'cn' : 'global'
const BASE_URL = String(process.env.MINIMAX_API_BASE || (REGION === 'cn' ? 'https://agent.minimax.cn' : 'https://agent.minimax.io')).replace(/\/$/, '')
// 流式端点从 API 域名推导（agent.<domain> → agent-stream.<domain>），与网页端行为一致
const streamUrlOf = base => base.replace('//agent.', '//agent-stream.')
const STREAM_BASE_URL = String(process.env.MINIMAX_STREAM_BASE || streamUrlOf(BASE_URL)).replace(/\/$/, '')
const REQUEST_TIMEOUT_MS = Number(process.env.MINIMAX_TIMEOUT_MS || 300000)
// 流式静默期心跳间隔：下游空闲超时普遍 60-120s，取 15s 留足余量
const HEARTBEAT_INTERVAL_MS = Number(process.env.MINIMAX_STREAM_HEARTBEAT_MS || 15000)

// 国际站服务端请求必须走境外出口，否则空 body 401（国内站直连即可）
// 注意：Node 内置 fetch 不认 npm 版 undici 的 dispatcher（版本不匹配报 INVALID_ARG），
// 代理模式下必须用 undici 自带的 fetch 配自己的 ProxyAgent
let proxyDispatcher = null
let proxyFetch = null
const proxyUrl = process.env.MINIMAX_PROXY_URL || process.env.PROXY_URL || ''
if (proxyUrl) {
    try {
        const undici = require('undici')
        proxyDispatcher = new undici.ProxyAgent(proxyUrl)
        proxyFetch = undici.fetch
        logger.info(`MiniMax 出站代理已启用: ${proxyUrl}`, 'MINIMAX')
    } catch (error) {
        logger.error(`MiniMax 出站代理初始化失败: ${error.message}`, 'MINIMAX')
    }
}
const doFetch = (url, options) => (proxyDispatcher && proxyFetch)
    ? proxyFetch(url, { ...options, dispatcher: proxyDispatcher })
    : fetch(url, options)

// 与现役网页客户端一致的 API 路径（minimax-cloud 前缀，区别于旧版 archon）
const AGENT_LIST_PATH = '/minimax-cloud/api/v1/agent'
const SESSION_PATH = '/minimax-cloud/api/v1/agent/{agent_id}/session'
const MESSAGE_PATH = '/minimax-cloud/api/v1/session/{session_id}/message'

// 上游网页端在**每条消息**里带 model 字段（bundle 里的 {content, model, turn_id, worktreeMode}），
// 不带就落到账号默认模型。正常路径走 models.js 的 resolveModel：跟随上游目录自动适配，
// 上游加/撤模型不用改这里。这张表只在目录彻底拉不到时兜底；
// 旧 preview ID 已被官方下线（2026-10-19），保留为兼容别名指向正式版，老配置不用改。
const FALLBACK_MODEL_BY_ID = {
    'minimax-m3': 'MiniMax-M3',
    'minimax-m3.1-flash': 'MiniMax-M3.1-Flash',
    'minimax-m3.1-flash-preview': 'MiniMax-M3.1-Flash'
}

/**
 * 构造上游的模型选择结构体（不是字符串！）。
 * 上游是 thrift 风格接口，model 字段要 ModelSelectionInput：
 *   { provider_id, model_id, variant, reasoning, thinking, context_limit, context_window, ... }
 * 直接传字符串会得到 400：Mismatch type api_common.ModelSelectionInput with value string。
 * context_window 由 resolveModel 按目录给出（取最大可选档，如 M3.1-Flash 的 1M）。
 */
const buildModelSelection = (upstreamModel, { thinking = false, contextWindow = 0 } = {}) => {
    if (!upstreamModel) return null
    const selection = { provider_id: 'minimax', model_id: upstreamModel }
    if (thinking) selection.variant = 'thinking'
    if (contextWindow) selection.context_window = contextWindow
    return selection
}

/**
 * 解析手填的上下文窗口（请求体 minimax_context_window 或 env MINIMAX_CONTEXT_WINDOW）：
 * 支持 512000 / "512000" / "512k" / "1m"（大小写不限），非法或空返回 0（走自动最大档）。
 */
const parseContextSize = value => {
    if (value == null || value === '') return 0
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric > 0 ? Math.floor(numeric) : 0
    const match = String(value).trim().toLowerCase().match(/^([0-9.]+)\s*([km])$/)
    if (!match) return 0
    const num = Number(match[1])
    if (!Number.isFinite(num) || num <= 0) return 0
    return Math.floor(num * (match[2] === 'm' ? 1e6 : 1e3))
}

/**
 * 解析请求级思考开关（请求体 minimax_thinking）：布尔或 "true"/"on"/"1" / "false"/"off"/"0"，
 * 无法识别返回 null（按模型名后缀与面板开关处理）。
 */
const parseThinkingFlag = value => {
    if (typeof value === 'boolean') return value
    if (value == null || value === '') return null
    const text = String(value).trim().toLowerCase()
    if (['true', 'on', '1'].includes(text)) return true
    if (['false', 'off', '0'].includes(text)) return false
    return null
}

/**
 * 解析 OpenAI 风格的思考开关（请求体 thinking）。
 * 客户端（如 HumanizeAI）注入的是 {"thinking":{"type":"disabled"}}，
 * 早期只认 minimax_thinking，导致前端「关闭思考」开关空转。
 * 无法识别返回 null（继续走 minimax_thinking / 面板开关 / 模型名后缀）。
 */
const parseOpenAiThinking = value => {
    if (typeof value === 'boolean') return value
    if (!value || typeof value !== 'object') return null
    const type = String(value.type || '').trim().toLowerCase()
    if (['disabled', 'none', 'off'].includes(type)) return false
    if (['enabled', 'on'].includes(type)) return true
    if (typeof value.enabled === 'boolean') return value.enabled
    return null
}
const USER_INFO_PATH = '/v1/api/user/info'

const identityOf = account => ({
    token: account.token,
    uuid: account.uuid || '',
    deviceId: account.deviceId || '',
    userId: account.userId ? String(account.userId) : '', // realUserID 超 2^53，保持字符串
    opTicket: account.opTicket || '',
    screenWidth: Number(account.screenWidth) || 0,
    screenHeight: Number(account.screenHeight) || 0,
    deviceMemory: Number(account.deviceMemory) || 0,
    cpuCoreNum: Number(account.cpuCoreNum) || 0,
    browserLanguage: account.browserLanguage || (REGION === 'global' ? 'en-US' : 'zh-CN'),
    browserPlatform: account.browserPlatform || 'Win32',
    region: account.region || REGION
})

// 账号级域名（绑定窗口实际落地的站点优先），不同区域账号各走各的域名
const baseOf = account => String(account.baseUrl || BASE_URL).replace(/\/$/, '')
const streamOf = account => String(account.streamBaseUrl || streamUrlOf(baseOf(account))).replace(/\/$/, '')

const baseHeaders = account => ({
    'Content-Type': 'application/json',
    Accept: '*/*',
    Origin: baseOf(account),
    Referer: `${baseOf(account)}/`,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    token: account.token
})

const buildSignedRequest = (account, urlPath, bodyObj, { streamHost = false } = {}) => {
    const bodyStr = bodyObj ? JSON.stringify(bodyObj) : ''
    const signed = signRequest({ bodyStr, identity: identityOf(account), urlPath })
    const host = streamHost ? streamOf(account) : baseOf(account)
    const url = `${host}${signed.signedPath}&token=${encodeURIComponent(account.token)}`
    return { url, bodyStr, headers: { ...baseHeaders(account), ...signed.headers } }
}

const decodeEnvelope = async response => {
    if (response.status === 401 || response.status === 403) {
        throw Object.assign(new Error('MiniMax 凭据被拒绝（401/403），token 可能已失效'), { status: 401, invalidToken: true })
    }
    const text = await response.text().catch(() => '')
    if (!response.ok) throw Object.assign(new Error(`MiniMax 上游错误 ${response.status}${text ? `: ${text.slice(0, 500)}` : ''}`), { status: response.status >= 500 ? 502 : response.status, retryable: response.status === 429 || response.status >= 500 })
    let payload
    try { payload = JSON.parse(text) } catch (_) { throw Object.assign(new Error('MiniMax 返回非 JSON（可能路径错误或被风控拦截）'), { status: 502 }) }
    const envelope = payload?.base_resp || payload?.statusInfo
    if (envelope) {
        const code = Number(envelope.status_code ?? envelope.code ?? 0)
        if (code !== 0) throw Object.assign(new Error(`MiniMax 上游拒绝: ${JSON.stringify(envelope).slice(0, 500)}`), { status: 502 })
    } else if (payload && 'code' in payload && Number(payload.code) !== 0) {
        // user/info 类接口的顶层信封：{code:0, message:'Success', ...}
        throw Object.assign(new Error(`MiniMax 上游拒绝: ${JSON.stringify(payload).slice(0, 500)}`), { status: 502 })
    }
    return payload
}

/** 指纹自动生成：uuid 横杠式；device_id 必须纯数字（非数字会让消息端点报神秘 400） */
const generateFingerprint = () => ({
    uuid: crypto.randomUUID(),
    deviceId: String(Math.floor(1e7 + Math.random() * 9e7)),
    screenWidth: 1920,
    screenHeight: 1080,
    deviceMemory: 16,
    cpuCoreNum: 8,
    browserLanguage: 'zh-CN',
    browserPlatform: 'Win32'
})

/** 准备账号：补齐 agent 侧开启序列（config → agents → connections），user/info 拿 realUserID */
async function prepareAccount(account) {
    const info = await fetchUserInfo(account)
    logger.debug('user/info 结果: ' + JSON.stringify(info), 'MINIMAX')
    // realUserID 必须先写回：agent 系列接口的签名查询都依赖它，缺了直接 401
    if (info.realUserID) { account.userId = info.realUserID }
    // 与网页端打开 Agent 页的序列一致：config 与 connections 各读一次（失败不阻断）
    for (const path of ['/minimax-cloud/api/v1/config', '/minimax-cloud/api/v1/channel/connections']) {
        try {
            const { url, headers } = buildSignedRequest(account, path, null)
            await doFetch(url, { headers, signal: AbortSignal.timeout(30_000) })
        } catch (_) {}
    }
    const agents = await fetchAgents(account)
    const preferred = agents.find(agent => agent.role === 'mavis') || agents.find(agent => agent.role === 'general') || agents[0]
    const updates = {}
    if (info.realUserID) { account.userId = info.realUserID; updates.userId = info.realUserID }
    if (!account.email && info.email) { account.email = info.email; updates.email = info.email }
    if (!account.display_name || /^MiniMax [0-9a-f]{6}$/.test(account.display_name)) {
        const label = info.name || info.email || info.phone || ''
        if (label) { account.display_name = label; updates.displayName = label }
    }
    if (preferred?.id) { account.agentId = preferred.id; updates.agentId = preferred.id }
    account.updatedAt = Date.now()
    pool.patchIdentity(account.id, updates)
    logger.info(`MiniMax 账号准备完成: ${account.display_name} (realUserID=${info.realUserID || '未知'}, agent=${preferred?.id || '未知'}, role=${preferred?.role || '-'})`, 'MINIMAX')
    return { realUserID: info.realUserID, agentId: preferred?.id || '', name: info.name, email: info.email }
}

/**
 * signin 系列查询串（user/info 等账号级接口专用，与聊天类 clientQuery 不同）：
 * - user_id 恒存在，缺失时为字面量 "0"
 * - 签名串里包含 op_ticket=undefined 字面量，线上请求却省略它（axios 丢弃 undefined 的行为）
 * - 没有 region 参数
 */
const buildSigninQuery = (identity, timestampMs) => {
    const isGlobal = (identity.region || 'global') === 'global'
    const lang = isGlobal ? 'en' : 'zh'
    const browserLanguage = identity.browserLanguage || (isGlobal ? 'en-US' : 'zh-CN')
    const pairs = [
        ['device_platform', 'web'],
        ['biz_id', '3'],
        ['app_id', '3001'],
        ['version_code', '22201'],
        ['unix', String(timestampMs)],
        ['timezone_offset', String(timezoneOffsetSec())],
        ['sys_language', lang],
        ['lang', lang],
        ['uuid', identity.uuid || ''],
        ['device_id', identity.deviceId || ''],
        ['os_name', 'Windows'],
        ['browser_name', 'Chrome'],
        ['device_memory', String(Number(identity.deviceMemory) || 16)],
        ['cpu_core_num', String(Number(identity.cpuCoreNum) || 8)],
        ['browser_language', browserLanguage],
        ['browser_platform', identity.browserPlatform || 'Win32'],
        ['user_id', identity.userId ? String(identity.userId) : '0'],
        ['op_ticket', 'undefined'],
        ['screen_width', String(Number(identity.screenWidth) || 1920)],
        ['screen_height', String(Number(identity.screenHeight) || 1080)],
        ['token', identity.token],
        ['client', 'web']
    ]
    const render = includeOpTicket => pairs
        .filter(([key]) => key !== 'op_ticket' || includeOpTicket)
        .map(([key, value]) => `${formEncode(key)}=${formEncode(value)}`)
        .join('&')
    return { signedQuery: render(true), wireQuery: render(false) }
}

const timezoneOffsetSec = () => -new Date().getTimezoneOffset() * 60

async function fetchUserInfo(account) {
    const identity = identityOf(account)
    const now = Date.now()
    const ts = Math.floor(now / 1000)
    const { signedQuery, wireQuery } = buildSigninQuery(identity, now)
    const signedPath = `${USER_INFO_PATH}?${signedQuery}`
    const wireUrl = `${baseOf(account)}${USER_INFO_PATH}?${wireQuery}&token=${encodeURIComponent(account.token)}`
    logger.debug('user/info 请求: ' + wireUrl.replace(/token=[^&]+/g, 'token=<redacted>'), 'MINIMAX')
    const headers = {
        ...baseHeaders(account),
        'x-timestamp': String(ts),
        'x-signature': computeXSignature(ts, ''),
        yy: computeYy(signedPath, '', now)
    }
    const response = await doFetch(wireUrl, { headers, signal: AbortSignal.timeout(30_000) })
    const bodyText = await response.text().catch(() => '')
    if (response.status === 401 || response.status === 403) {
        throw Object.assign(new Error(`MiniMax 凭据被拒绝（${response.status}）: ${bodyText.slice(0, 160) || '空响应体'}`), { status: 401, invalidToken: true })
    }
    if (!response.ok) throw Object.assign(new Error(`MiniMax 上游错误 ${response.status}: ${bodyText.slice(0, 500)}`), { status: response.status >= 500 ? 502 : response.status, retryable: response.status === 429 || response.status >= 500 })
    let payload
    try { payload = JSON.parse(bodyText) } catch (_) { throw Object.assign(new Error('MiniMax 返回非 JSON（可能路径错误或被风控拦截）'), { status: 502 }) }
    let core = payload?.userInfo ? payload.userInfo : payload
    core = core?.userInfo || core?.data?.userInfo || core || {}
    const scalar = value => typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : ''
    return { realUserID: scalar(core.realUserID) || scalar(core.real_user_id), name: scalar(core.name), email: scalar(core.email), phone: scalar(core.phone), shortID: scalar(core.userID) }
}

async function fetchAgents(account) {
    const { url, headers } = buildSignedRequest(account, AGENT_LIST_PATH, null)
    const response = await doFetch(url, { headers, signal: AbortSignal.timeout(30_000) })
    const payload = await decodeEnvelope(response)
    const list = payload?.agents || payload?.data?.agents || payload?.data || []
    if (!Array.isArray(list)) return []
    return list.map(entry => ({
        id: String(entry?.name ?? entry?.id ?? '').trim(), // 上游把数字 id 放在 name 字段
        role: String(entry?.agent_role ?? entry?.role ?? '').trim().toLowerCase()
    })).filter(agent => Boolean(agent.id))
}

/** 每次请求新建会话（无状态，与现役实现一致，避免会话串台与 409） */
async function createSession(account, externalSignal = null) {
    const agentId = account.agentId
    if (!agentId) throw Object.assign(new Error('MiniMax 账号尚未完成准备（缺 agentId）'), { status: 400, needsPrepare: true })
    const body = { agent_id: agentId, worktreeMode: false }
    const { url, bodyStr, headers } = buildSignedRequest(account, SESSION_PATH.replace('{agent_id}', agentId), body)
    const signal = combineSignals(AbortSignal.timeout(30_000), externalSignal)
    const response = await doFetch(url, { method: 'POST', headers, body: bodyStr, signal })
    const payload = await decodeEnvelope(response)
    const sessionId = payload?.session_id || payload?.data?.session_id
    if (!sessionId) throw Object.assign(new Error('MiniMax 会话创建响应缺少 session_id'), { status: 502 })
    return sessionId
}

/** toolUse 是智能体回合的中间边界（前言→服务端执行工具→最终回复），不算流结束；只有 stop 类才是终态 */
const isTerminalFinish = reason => Boolean(reason) && !/^tooluse$/i.test(String(reason))

/** 解析一行 SSE 数据为内容增量；返回 { delta, finished, fallback } */
const parseSseLine = line => {
    if (!line.startsWith('data:')) return null
    let event
    try { event = JSON.parse(line.slice(5).trim()) } catch (_) { return null }
    if (!event || typeof event !== 'object') return null
    const result = { delta: '', finished: false, fallback: '' }
    if (event.error) throw Object.assign(new Error(`MiniMax 上游错误: ${event.error.message || JSON.stringify(event.error).slice(0, 500)}`), { status: 502 })
    const chunk = event.agent_message_chunk || event.agentMessageChunk
    if (chunk && typeof chunk === 'object') {
        const text = chunk.msg_content ?? chunk.msgContent ?? chunk.content ?? chunk.text ?? ''
        if (typeof text === 'string' && text) result.delta += text
        if (chunk.finish === true && isTerminalFinish(chunk.finish_reason)) result.finished = true
    }
    const message = event.agent_message || event.agentMessage
    if (message && typeof message === 'object') {
        if (message.role === 'assistant' && typeof message.msg_content === 'string') result.fallback = message.msg_content
        if (isTerminalFinish(message.finish_reason)) result.finished = true
    }
    return result
}

async function consumeSse(response, onDelta) {
    let content = ''
    let fallback = ''
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finished = false
    // 上游思考阶段可能长时间只发非正文事件（正文解析不到 → 一个字节都不下发），
    // 下游按「空闲多久没收到字节」判卡死（HumanizeAI 是 120s）就会被误杀。
    // 这里在静默期定时下发心跳，让下游的空闲计时器持续重置。
    let lastEmit = Date.now()
    const heartbeat = setInterval(() => {
        if (Date.now() - lastEmit < HEARTBEAT_INTERVAL_MS) return
        lastEmit = Date.now()
        try { onDelta?.({ type: 'heartbeat' }) } catch (_) {}
    }, HEARTBEAT_INTERVAL_MS)
    try {
        while (!finished) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let newlineIndex
            while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, newlineIndex).trim()
                buffer = buffer.slice(newlineIndex + 1)
                if (!line.startsWith('data:')) continue
                const parsed = parseSseLine(line)
                if (!parsed) continue
                if (parsed.delta) { content += parsed.delta; lastEmit = Date.now(); onDelta?.({ type: 'content', text: parsed.delta }) }
                if (parsed.fallback) fallback = parsed.fallback
                if (parsed.finished) { finished = true; break }
            }
        }
    } finally {
        clearInterval(heartbeat)
    }
    if (!content && fallback) {
        content = fallback
        onDelta?.({ type: 'content', text: fallback })
    }
    return content
}

async function sendMessage(account, sessionId, content, onDelta, mode = '', modelSelection = null, externalSignal = null) {
    const body = { content, turn_id: crypto.randomUUID(), worktreeMode: false }
    // mode 仅在有值时携带（think = 深度思考；普通聊天路径从来不需要它）
    if (mode) body.mode = mode
    // 上游模型：网页端就是逐条消息带 model（ModelSelectionInput 结构体）
    if (modelSelection) body.model = modelSelection
    const path = MESSAGE_PATH.replace('{session_id}', sessionId)
    const { url, bodyStr, headers } = buildSignedRequest(account, path, body, { streamHost: true })
    const signal = combineSignals(AbortSignal.timeout(REQUEST_TIMEOUT_MS), externalSignal)
    const response = await doFetch(url, { method: 'POST', headers, body: bodyStr, signal })
    if (!response.ok) {
        const errorText = await response.text().catch(() => '')
        throw Object.assign(new Error(`MiniMax 上游错误 ${response.status}${errorText ? `: ${errorText.slice(0, 500)}` : ''}`), { status: response.status === 401 || response.status === 403 ? 401 : response.status >= 500 ? 502 : response.status, retryable: response.status === 429 || response.status >= 500 })
    }
    return consumeSse(response, onDelta)
}

const textOf = content => {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.map(item => typeof item === 'string' ? item : item?.type === 'text' ? item.text || '' : '').filter(Boolean).join('\n')
    return content == null ? '' : String(content)
}

/** 历史折叠成上游单字符串（系统指令/用户/助手前缀 + 最后一问） */
const buildFlattenedContent = (rawBody, hasTools) => {
    const folded = foldToolMessages(Array.isArray(rawBody.messages) ? rawBody.messages : [])
    const parts = []
    for (const message of folded.slice(0, -1)) {
        const text = textOf(message?.content).trim()
        if (!text) continue
        if (message.role === 'system') parts.push(`系统指令: ${text}`)
        else if (message.role === 'assistant') parts.push(`助手: ${text}`)
        else parts.push(`用户: ${text}`)
    }
    if (hasTools) parts.push(buildToolSystemPrompt(rawBody.tools, { tool_choice: rawBody.tool_choice }))
    const last = folded[folded.length - 1]
    const lastText = last ? textOf(last.content).trim() : ''
    const prefix = parts.join('\n\n')
    return prefix ? `${prefix}\n\n用户说: ${lastText}` : lastText
}

const requiresToolCall = toolChoice => Boolean(toolChoice === 'required'
    || (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name))

/** 解析 JWT payload（绑定流程提取邮箱/昵称等用）；无效返回 null */
const parseJwtPayload = token => {
    try { const { jwtDecode } = require('jwt-decode'); return jwtDecode(String(token || '')) || null } catch (_) { return null }
}

const buildRequiredRetryHint = toolChoice => {
    if (toolChoice && typeof toolChoice === 'object' && toolChoice.function?.name) {
        return `You did not call any tool in your previous reply. You MUST now call the tool \`${toolChoice.function.name}\` using the <tool_call>...</tool_call> format and nothing else.`
    }
    return 'You did not call any tool in your previous reply. You MUST now call exactly one tool using the <tool_call>...</tool_call> format and nothing else.'
}

/**
 * MiniMax 补全核心：消费 OpenAI 格式请求体，流式回调增量，返回聚合结果
 */
async function complete(rawBody, handlers = {}) {
    const requestedModel = String(rawBody.model || 'minimax-m3')
    // 上下文窗口三级来源：请求体 minimax_context_window > env MINIMAX_CONTEXT_WINDOW > 自动最大档
    const rawContextWindow = rawBody.minimax_context_window ?? process.env.MINIMAX_CONTEXT_WINDOW
    const contextWindowSize = parseContextSize(rawContextWindow)
    if (!contextWindowSize && rawContextWindow != null && String(rawContextWindow).trim() !== '' && Number(rawContextWindow) !== 0) {
        logger.warn(`minimax_context_window 值无法解析（${String(rawContextWindow).slice(0, 40)}），改用自动最大档`, 'MINIMAX')
    }
    // 思考四级来源：请求体 thinking（OpenAI 风格）> minimax_thinking > 面板开关 > 模型名 -thinking 后缀
    const openAiThinking = parseOpenAiThinking(rawBody.thinking)
    const flagThinking = parseThinkingFlag(rawBody.minimax_thinking)
    let thinking = /-thinking$/i.test(requestedModel)
    if (openAiThinking !== null) {
        thinking = openAiThinking
    } else if (flagThinking !== null) {
        thinking = flagThinking
    } else if (rawBody.minimax_thinking != null && rawBody.minimax_thinking !== '') {
        logger.warn(`minimax_thinking 值无法识别（${String(rawBody.minimax_thinking).slice(0, 40)}），按模型名后缀处理`, 'MINIMAX')
    } else if (config.minimaxThinking === 'on') {
        thinking = true
    } else if (config.minimaxThinking === 'off') {
        thinking = false
    }
    const hasTools = Array.isArray(rawBody.tools) && rawBody.tools.length > 0
    let toolParser = hasTools ? createToolCallStreamParser() : null
    const collectedToolCalls = []
    let content = ''
    const handleDelta = delta => {
        // 心跳只用于保活，不参与正文累加（否则会把 undefined 拼进结果）
        if (delta.type === 'heartbeat') { handlers.onDelta?.(delta); return }
        if (!toolParser) { content += delta.text; handlers.onDelta?.(delta); return }
        const parsed = toolParser.push(delta.text)
        if (parsed.textDelta) { content += parsed.textDelta; handlers.onDelta?.({ type: 'content', text: parsed.textDelta }) }
        for (const call of parsed.completedCalls) { collectedToolCalls.push(call); handlers.onToolCalls?.([call]) }
    }

    const promptText = buildFlattenedContent(rawBody, hasTools)
    if (!promptText.trim()) { const error = new Error('messages 不能为空'); error.status = 400; throw error }

    // 单次尝试：自取账号 → 同账号会话串行执行；失败（含 fetch failed/凭据失效）在这里统一熔断并释放
    const attemptTurn = async bodyText => {
        const attemptAccount = pool.acquire()
        if (!attemptAccount) { const error = new Error('当前没有可用的 MiniMax 账号'); error.status = 503; throw error }
        try {
            const output = await pool.serialize(attemptAccount, async () => {
                // 账号未准备（缺 realUserID/agentId）时先跑准备序列
                if (!attemptAccount.userId || !attemptAccount.agentId) {
                    try { await prepareAccount(attemptAccount) } catch (error) { logger.warn('MiniMax 账号准备失败: ' + error.message, 'MINIMAX') }
                }
                if (!attemptAccount.agentId) { const error = new Error('MiniMax 账号缺少 agentId（准备失败），请检查 token 是否有效'); error.status = 400; throw error }
                const sessionId = await createSession(attemptAccount, handlers.signal || null)
                // thinking 变体：消息体带 mode:"think"（与存活项目实现一致，仅在有值时携带）
                const mode = thinking ? 'think' : ''
                const resolved = await resolveModel(requestedModel, contextWindowSize).catch(() => null)
                const selection = buildModelSelection(resolved?.upstreamModelId, { thinking, contextWindow: resolved?.contextWindow || 0 })
                return sendMessage(attemptAccount, sessionId, bodyText, handleDelta, mode, selection, handlers.signal || null)
            })
            return { output, account: attemptAccount }
        } catch (error) {
            // 下游主动断开（客户端超时/取消）不是账号的过错：不冷却、不计失败
            if (error?.name === 'AbortError' || /下游客户端已断开/.test(String(error?.message || ''))) {
                pool.release(attemptAccount, { success: true })
                throw error
            }
            pool.markCooldown(attemptAccount, error.status === 429 ? 60_000 : 10_000)
            pool.release(attemptAccount, { success: false, cooldownMs: error.invalidToken ? 30 * 60_000 : 0 })
            logger.warn('MiniMax 账号请求失败: ' + attemptAccount.id + ' (' + error.message + ')', 'MINIMAX')
            throw error
        }
    }

    // 上游偶发"回合被丢"：流正常结束但零文本（面板只能显示"模型未返回文本内容"）。
    // 空回复不计账号过错（只轮换不熔断），静默重试一次；仍为空则按原行为返回空内容。
    const isEmptyTurn = outcome => !outcome.output && !content && collectedToolCalls.length === 0
    const resetAccumulator = () => {
        content = ''
        collectedToolCalls.length = 0
        if (hasTools) toolParser = createToolCallStreamParser()
    }

    let result = await attemptTurn(promptText)
    if (isEmptyTurn(result)) {
        resetAccumulator()
        logger.warn(`MiniMax 上游空回合 (${result.account.id})，自动换账号重试一次`, 'MINIMAX')
        pool.release(result.account, { success: false })
        result = await attemptTurn(promptText)
    }
    let output = result.output
    if (hasTools && collectedToolCalls.length === 0 && requiresToolCall(rawBody.tool_choice)) {
        logger.warn('tool_choice=required 首次未触发工具调用，追加强约束重试一次', 'MINIMAX')
        output = (await attemptTurn(`${promptText}\n\n系统指令: ${buildRequiredRetryHint(rawBody.tool_choice)}`)).output
    }
    if (toolParser) {
        const tail = toolParser.flush()
        if (tail.textDelta) { content += tail.textDelta; handlers.onDelta?.({ type: 'content', text: tail.textDelta }) }
        for (const call of tail.completedCalls) { collectedToolCalls.push(call); handlers.onToolCalls?.([call]) }
    }
    if (!content && output) content = output
    // 清掉上游内部的前端交付标记（引用的是上游沙箱工作区文件，对调用方无意义）
    content = content.replace(/<deliver-assets>[\s\S]*?<\/deliver-assets>/gi, '').replace(/[ \t]+$/, '')
    const usage = { input: Math.ceil(promptText.length / 4), output: Math.ceil(content.length / 4) }
    pool.release(result.account, { success: content ? true : false, usage })
    try {
        usageLedger.record({ model: getRequestModel() || rawBody.model, channel: 'minimax', input: usage.input, output: usage.output, calls: 1 })
    } catch (_) {}
    return { content, toolCalls: collectedToolCalls, finishReason: collectedToolCalls.length > 0 ? 'tool_calls' : 'stop', model: requestedModel, account: result.account }
}

module.exports = {
    complete, prepareAccount, fetchUserInfo, fetchAgents, createSession, sendMessage,
    parseSseLine, consumeSse, buildFlattenedContent, requiresToolCall, buildRequiredRetryHint,
    generateFingerprint, identityOf, buildSignedRequest, parseJwtPayload, doFetch, parseContextSize, parseThinkingFlag,
    BASE_URL, STREAM_BASE_URL, AGENT_LIST_PATH, SESSION_PATH, MESSAGE_PATH, USER_INFO_PATH
}

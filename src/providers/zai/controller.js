const { generateUUID } = require('../../utils/tools.js')
const { createUsageObject } = require('../../utils/precise-tokenizer.js')
const { logger } = require('../../utils/logger')
const usageLedger = require('../../utils/usage-ledger.js')
const { getRequestModel } = require('../../utils/request-context.js')
const {
    buildToolSystemPrompt,
    foldToolMessages,
    createToolCallStreamParser
} = require('../../utils/tool-prompt.js')
const { sendZaiChatRequest } = require('./client.js')
const { stripZaiPrefix, getZaiModelCapabilities } = require('./models.js')
const pool = require('./pool.js')
const {
    createZaiTextAccumulator,
    createDetailsSplitter,
    parseZaiSSEStream,
    extractZaiStreamError,
    isSecurityChallengeLike
} = require('./stream.js')

/**
 * z.ai 聊天完成控制器
 * 核心是 runZaiCompletion：消费 OpenAI 格式请求，通过 handlers 回调输出增量，
 * OpenAI 端点与 Anthropic 端点各自实现 handlers 写不同协议格式。
 */

const setResponseHeaders = (res, stream) => {
    try {
        if (stream) {
            res.set({
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive'
            })
        } else {
            res.set({ 'Content-Type': 'application/json' })
        }
    } catch (e) {
        logger.error('设置响应头失败', 'ZAI', '', e)
    }
}

/**
 * OpenAI messages → z.ai 上游 messages
 * - tool/assistant.tool_calls 经 foldToolMessages 折叠为纯文本
 * - 多模态数组取 text 部分（图片上传第一版不支持，降级文本）
 * @returns {{ messages: Array<{role, content}>, lastUserText: string }}
 */
const buildZaiMessages = (messages) => {
    const folded = foldToolMessages(Array.isArray(messages) ? messages : [])
    const out = []
    let lastUserText = ''

    for (const message of folded) {
        if (!message || typeof message !== 'object') continue
        const role = message.role === 'system' || message.role === 'assistant' ? message.role : 'user'
        let content = message.content
        if (Array.isArray(content)) {
            content = content
                .map(item => {
                    if (typeof item === 'string') return item
                    if (item?.type === 'text') return item.text || ''
                    return ''
                })
                .filter(Boolean)
                .join('\n')
        }
        content = typeof content === 'string' ? content : ''
        if (!content && role !== 'system') continue
        out.push({ role, content })
        if (role === 'user') lastUserText = content
    }

    return { messages: out, lastUserText }
}

const attributeUsage = (account, usage, model) => {
    if (!account?.email || !usage) return
    const input = Number(usage.prompt_tokens) || 0
    const output = Number(usage.completion_tokens) || 0
    try {
        pool.accumulateStats(account.email, { input, output })
    } catch (e) { /* 静默 */ }
    try {
        usageLedger.record({ model: model || getRequestModel(), channel: 'zai', input, output, calls: 1 })
    } catch (_) {}
}

const buildErrorMessage = (error) => {
    const status = Number(error?.status) || 500
    return {
        status,
        body: {
            error: {
                message: error?.message || 'z.ai upstream error',
                type: status >= 500 ? 'server_error' : 'invalid_request_error',
                code: error?.code
            }
        }
    }
}

/**
 * z.ai 完成核心：消费 OpenAI 格式请求体，流式回调增量，返回最终聚合结果
 * @param {Object} rawBody - OpenAI 格式请求体（model 可带 zai: 前缀）
 * @param {Object} [handlers]
 * @param {(text:string)=>void} [handlers.onContent] - 正文增量
 * @param {(text:string)=>void} [handlers.onReasoning] - 推理增量
 * @param {(calls:Array)=>void} [handlers.onToolCalls] - 解析完成的工具调用（每批一次）
 * @returns {Promise<{content:string, reasoning:string, toolCalls:Array, usage:Object, finishReason:string, model:string}>}
 */
const runZaiCompletion = async (rawBody, handlers = {}) => {
    const { onContent, onReasoning, onToolCalls } = handlers
    const model = stripZaiPrefix(rawBody.model)
    const messagesInput = Array.isArray(rawBody.messages) ? rawBody.messages : []
    if (messagesInput.length === 0) {
        const error = new Error('messages 不能为空')
        error.status = 400
        throw error
    }

    const capabilities = await getZaiModelCapabilities(model)

    // 工具注入（与 qwen 链路同方案：提示词注入 + 文本协议解析）
    const hasTools = Array.isArray(rawBody.tools) && rawBody.tools.length > 0
    let preparedMessages = messagesInput
    if (hasTools) {
        const toolSystemPrompt = buildToolSystemPrompt(rawBody.tools, { tool_choice: rawBody.tool_choice })
        preparedMessages = [{ role: 'system', content: toolSystemPrompt }, ...messagesInput]
    }

    const { messages, lastUserText } = buildZaiMessages(preparedMessages)

    // 能力以 /api/models 实际返回的 capabilities 为准（未知模型按上游默认：thinking 开启）
    const thinkingEnabled = rawBody.enable_thinking === false
        ? false
        : (capabilities ? capabilities.enable_thinking !== false : true)
    let reasoningEffort = null
    if (rawBody.reasoning_effort && capabilities?.reasoning_effort === true && ['high', 'max'].includes(rawBody.reasoning_effort)) {
        reasoningEffort = rawBody.reasoning_effort
    }

    const result = await sendZaiChatRequest({
        model,
        messages,
        prompt: lastUserText || JSON.stringify(messages).slice(0, 512),
        thinking: thinkingEnabled,
        reasoningEffort,
        webSearch: rawBody.web_search === true
    })

    if (!result.status || !result.response) {
        throw result.error || new Error('Request failed')
    }

    const account = result.account
    const accumulator = createZaiTextAccumulator(logger)
    const splitter = createDetailsSplitter()
    const toolParser = hasTools ? createToolCallStreamParser() : null
    const collectedToolCalls = []

    let content = ''
    let reasoning = ''
    let streamError = null

    const emitToolCalls = (calls) => {
        for (const call of calls || []) {
            collectedToolCalls.push(call)
            if (onToolCalls) onToolCalls([call])
        }
    }

    const emitContentText = (text) => {
        if (!text) return
        if (toolParser) {
            const parsed = toolParser.push(text)
            if (parsed.textDelta) {
                content += parsed.textDelta
                if (onContent) onContent(parsed.textDelta)
            }
            emitToolCalls(parsed.completedCalls)
        } else {
            content += text
            if (onContent) onContent(text)
        }
    }

    await parseZaiSSEStream(result.response, event => {
        if (streamError) return

        if (isSecurityChallengeLike(event)) {
            pool.recordSecurityChallenge(account.email)
            streamError = new Error('z.ai 上游触发安全验证（验证码/风控），账号进入冷却')
            streamError.status = 503
            streamError.code = 'ZAI_SECURITY_CHALLENGE'
            return
        }

        const embeddedError = extractZaiStreamError(event)
        if (embeddedError) {
            streamError = new Error(`z.ai 上游错误: ${embeddedError}`)
            streamError.status = 502
            streamError.code = 'ZAI_UPSTREAM_ERROR'
            return
        }

        const data = event?.data && typeof event.data === 'object' ? event.data : null
        if (!data) return
        const appended = accumulator.apply(data)
        if (appended) {
            // z.ai 新版 SSE 用 data.phase 标记片段类型：thinking 是推理过程，
            // 不能混进正文（否则客户端会看到「The user is asking...收到」这种拼接）。
            if (data.phase === 'thinking') {
                reasoning += appended
                if (onReasoning) onReasoning(appended)
                return
            }
            const parts = splitter.push(appended)
            if (parts.reasoning) {
                reasoning += parts.reasoning
                if (onReasoning) onReasoning(parts.reasoning)
            }
            if (parts.content) emitContentText(parts.content)
        }
    })

    if (streamError) throw streamError

    const tail = splitter.flush()
    if (tail.reasoning) {
        reasoning += tail.reasoning
        if (onReasoning) onReasoning(tail.reasoning)
    }
    if (tail.content) emitContentText(tail.content)

    if (toolParser) {
        const flushed = toolParser.flush()
        if (flushed.textDelta) {
            content += flushed.textDelta
            if (onContent) onContent(flushed.textDelta)
        }
        emitToolCalls(flushed.completedCalls)
    }

    const toolCalls = collectedToolCalls
    let cleanedContent = content

    // 上游只有推理没有正文时，把推理提升为 content，保证严格客户端拿到字符串
    if (!cleanedContent && reasoning && toolCalls.length === 0) {
        cleanedContent = reasoning
        reasoning = ''
        logger.warn('z.ai 上游未返回最终答案，已将推理内容兼容输出到 content', 'ZAI')
    }

    if (!cleanedContent && toolCalls.length === 0) {
        const error = new Error('z.ai 上游返回了空内容，请重试或更换提示词')
        error.status = 502
        error.code = 'ZAI_EMPTY_RESPONSE'
        throw error
    }

    if (result.transport === 'browser') {
        pool.recordSuccess(account.email)
        logger.success('z.ai 聊天完成并返回有效内容', 'ZAI')
    }
    let usage = createUsageObject(rawBody.messages || '', reasoning + content, null)
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
    attributeUsage(account, usage, model)

    const finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop'
    return { content: cleanedContent, reasoning, toolCalls, usage, finishReason, model }
}

/**
 * OpenAI 端点：/v1/chat/completions（zai 分流入口）
 */
const handleZaiChatCompletion = async (req, res) => {
    try {
        const raw = req.body || {}
        const stream = raw.stream === true || raw.stream === 'true'
        const messageId = `chatcmpl-${generateUUID()}`

        if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
            return res.status(400).json({ error: { message: 'messages 不能为空', type: 'invalid_request_error' } })
        }

        if (!stream) {
            const outcome = await runZaiCompletion(raw)
            const assistantMessage = {
                role: 'assistant',
                content: outcome.toolCalls.length > 0 && !outcome.content ? null : outcome.content
            }
            if (outcome.reasoning) assistantMessage.reasoning_content = outcome.reasoning
            if (outcome.toolCalls.length > 0) assistantMessage.tool_calls = outcome.toolCalls
            setResponseHeaders(res, false)
            return res.json({
                id: messageId,
                object: 'chat.completion',
                created: Math.round(Date.now() / 1000),
                model: outcome.model,
                choices: [{
                    index: 0,
                    message: assistantMessage,
                    finish_reason: outcome.finishReason === 'tool_calls' ? 'tool_calls' : 'stop'
                }],
                usage: outcome.usage
            })
        }

        // 流式
        setResponseHeaders(res, true)
        const writeChunk = (delta, finishReason = null) => {
            res.write(`data: ${JSON.stringify({
                id: messageId,
                object: 'chat.completion.chunk',
                created: Math.round(Date.now() / 1000),
                choices: [{ index: 0, delta, finish_reason: finishReason }]
            })}\n\n`)
        }

        const outcome = await runZaiCompletion(raw, {
            onContent: text => writeChunk({ content: text }),
            onReasoning: text => writeChunk({ reasoning_content: text }),
            onToolCalls: calls => {
                for (const call of calls) {
                    writeChunk({
                        tool_calls: [{
                            index: call.index,
                            id: call.id,
                            type: 'function',
                            function: { name: call.function.name, arguments: '' }
                        }]
                    })
                    const args = call.function.arguments || ''
                    for (let offset = 0; offset < args.length; offset += 32) {
                        writeChunk({
                            tool_calls: [{
                                index: call.index,
                                function: { arguments: args.slice(offset, offset + 32) }
                            }]
                        })
                    }
                }
            }
        })

        writeChunk({}, outcome.finishReason === 'tool_calls' ? 'tool_calls' : 'stop')
        res.write(`data: ${JSON.stringify({
            id: messageId,
            object: 'chat.completion.chunk',
            created: Math.round(Date.now() / 1000),
            choices: [],
            usage: outcome.usage
        })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
    } catch (error) {
        logger.error('z.ai 聊天处理错误', 'ZAI', '', error)
        if (!res.headersSent) {
            const { status, body } = buildErrorMessage(error)
            if (error?.retryAfter) res.set('Retry-After', String(error.retryAfter))
            res.status(status).json(body)
        } else {
            try {
                res.write(`data: ${JSON.stringify({ error: { message: error.message, type: 'upstream_error', code: error.code || 'ZAI_UPSTREAM_ERROR' } })}\n\n`)
                res.write('data: [DONE]\n\n')
                res.end()
            } catch (_) { /* 已关闭 */ }
        }
    }
}

module.exports = {
    handleZaiChatCompletion,
    runZaiCompletion,
    buildZaiMessages
}

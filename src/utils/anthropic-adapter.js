const crypto = require('crypto')
const { logger } = require('./logger')

/**
 * 通用 Anthropic → OpenAI → Anthropic 适配器。
 *
 * 各 provider（kimi / minimax / miora）的 controller 输出的是 OpenAI 格式
 * （非流式 chat.completion / 流式 chat.completion.chunk），这里把它们包一层，
 * 让 /v1/messages 也能拿到原生 Anthropic 的 content block（含 thinking / tool_use）。
 *
 * z.ai 有自己的 anthropic.js（历史实现），继续保留；本适配器用于其余通道，
 * 避免每个通道复制一份 Anthropic 事件拼装逻辑。
 */

const estimateTokens = value => Math.ceil(String(value || '').length / 4)

const textFromAnthropicContent = content => {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
        .filter(block => block && block.type === 'text')
        .map(block => block.text || '')
        .join('\n')
}

/** Anthropic system（string | text blocks）→ 字符串 */
const normalizeSystem = system => {
    if (!system) return ''
    if (typeof system === 'string') return system
    if (Array.isArray(system)) {
        return system.filter(block => block && block.type === 'text').map(block => block.text || '').join('\n')
    }
    return ''
}

/**
 * Anthropic messages → OpenAI messages。
 * - text / image 直接映射；
 * - assistant 的 tool_use 收进 tool_calls；
 * - user 的 tool_result 映射成 role=tool。
 */
const convertAnthropicMessages = messages => {
    const out = []
    for (const message of Array.isArray(messages) ? messages : []) {
        if (!message || typeof message !== 'object') continue
        const role = message.role === 'assistant' ? 'assistant' : 'user'
        const blocks = Array.isArray(message.content)
            ? message.content
            : [{ type: 'text', text: String(message.content ?? '') }]

        if (role === 'assistant') {
            const textParts = []
            const toolCalls = []
            for (const block of blocks) {
                if (!block || typeof block !== 'object') continue
                if (block.type === 'text') textParts.push(block.text || '')
                if (block.type === 'tool_use') {
                    toolCalls.push({
                        id: block.id || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
                        type: 'function',
                        function: {
                            name: block.name || 'unknown',
                            arguments: JSON.stringify(block.input || {})
                        }
                    })
                }
            }
            out.push({
                role: 'assistant',
                content: textParts.join('\n') || (toolCalls.length ? null : ''),
                ...(toolCalls.length ? { tool_calls: toolCalls } : {})
            })
            continue
        }

        // user 消息可能同时包含普通文本和 tool_result，需拆成多条 OpenAI 消息
        const parts = []
        for (const block of blocks) {
            if (!block || typeof block !== 'object') continue
            if (block.type === 'text') {
                parts.push({ type: 'text', text: block.text || '' })
            } else if (block.type === 'image') {
                const source = block.source || {}
                const url = source.type === 'base64'
                    ? `data:${source.media_type || 'image/png'};base64,${source.data || ''}`
                    : source.url
                if (url) parts.push({ type: 'image_url', image_url: { url } })
            } else if (block.type === 'tool_result') {
                const content = typeof block.content === 'string'
                    ? block.content
                    : (Array.isArray(block.content) ? textFromAnthropicContent(block.content) : JSON.stringify(block.content ?? ''))
                out.push({ role: 'tool', tool_call_id: block.tool_use_id, content })
            }
        }
        if (parts.length) {
            out.push({
                role: 'user',
                content: parts.every(part => part.type === 'text') ? parts.map(part => part.text).join('\n') : parts
            })
        }
    }
    return out
}

/** Anthropic tools → OpenAI tools */
const convertAnthropicTools = tools => (Array.isArray(tools) ? tools : [])
    .filter(tool => tool && tool.name)
    .map(tool => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description || '',
            parameters: tool.input_schema || tool.parameters || { type: 'object', properties: {} }
        }
    }))

/** Anthropic tool_choice → OpenAI tool_choice */
const convertAnthropicToolChoice = choice => {
    if (!choice || typeof choice === 'string') return choice || 'auto'
    if (choice.type === 'auto') return 'auto'
    if (choice.type === 'any') return 'required'
    if (choice.type === 'none') return 'none'
    if (choice.type === 'tool' && choice.name) return { type: 'function', function: { name: choice.name } }
    return 'auto'
}

/** Anthropic 请求体 → OpenAI chat 请求体 */
const buildOpenAIRequest = body => {
    const messages = []
    const system = normalizeSystem(body.system)
    if (system) messages.push({ role: 'system', content: system })
    messages.push(...convertAnthropicMessages(body.messages))

    const tools = convertAnthropicTools(body.tools)
    return {
        model: body.model,
        messages,
        stream: body.stream === true,
        ...(tools.length ? { tools, tool_choice: convertAnthropicToolChoice(body.tool_choice) } : {}),
        ...(body.thinking && body.thinking.type !== 'disabled' ? { enable_thinking: true } : {}),
        ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
        ...(body.top_p !== undefined ? { top_p: body.top_p } : {})
    }
}

const stopReasonOf = toolCalls => (toolCalls.length > 0 ? 'tool_use' : 'end_turn')

const buildAnthropicMessage = (payload, body, messageId) => {
    const choice = payload?.choices?.[0] || {}
    const message = choice.message || {}
    const content = []

    if (message.reasoning_content) {
        content.push({ type: 'thinking', thinking: message.reasoning_content })
    }
    if (message.content) {
        content.push({ type: 'text', text: message.content })
    }
    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        let input = {}
        try { input = JSON.parse(call.function?.arguments || '{}') } catch (_) { input = { raw: call.function?.arguments || '' } }
        content.push({
            type: 'tool_use',
            id: call.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
            name: call.function?.name || 'unknown',
            input
        })
    }

    const usage = payload?.usage || {}
    return {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: payload?.model || body.model,
        content,
        stop_reason: stopReasonOf(Array.isArray(message.tool_calls) ? message.tool_calls : []),
        stop_sequence: null,
        usage: {
            input_tokens: Number(usage.prompt_tokens) || estimateTokens(JSON.stringify(body.messages || [])),
            output_tokens: Number(usage.completion_tokens) || (
                estimateTokens(message.content) + estimateTokens(message.reasoning_content)
            )
        }
    }
}

/**
 * 流式适配器：接收 provider 写出的 OpenAI SSE，转成 Anthropic SSE。
 * 同时实现 res.set/status/json/end，可直接作为 handleXxxChatCompletion 的 res 参数。
 */
class AnthropicStreamAdapter {
    constructor(res, body, messageId) {
        this.res = res
        this.body = body
        this.messageId = messageId
        this.statusCode = 200
        this.buffer = ''
        this.started = false
        this.completed = false
        this.nextIndex = 0
        this.openBlock = null // 当前打开的 text / thinking 块
        this.toolBlocks = new Map() // OpenAI tool_calls index → { index, id, name }
        this.outputTokens = 0
    }

    get headersSent() { return this.started }

    set() { return this }
    setHeader(name, value) { if (!this.started) this.res.setHeader(name, value); return this }
    status(code) { this.statusCode = code; return this }
    flushHeaders() { if (typeof this.res.flushHeaders === 'function') this.res.flushHeaders() }

    start() {
        if (this.started) return
        this.started = true
        this.res.status(this.statusCode)
        this.res.set({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        })
        this.flushHeaders()
        this.emit('message_start', {
            type: 'message_start',
            message: {
                id: this.messageId,
                type: 'message',
                role: 'assistant',
                model: this.body.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: estimateTokens(JSON.stringify(this.body.messages || [])), output_tokens: 0 }
            }
        })
    }

    emit(event, data) {
        this.start()
        this.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }

    closeOpenBlock() {
        if (!this.openBlock) return
        this.emit('content_block_stop', { type: 'content_block_stop', index: this.openBlock.index })
        this.openBlock = null
    }

    ensureBlock(type, initial) {
        if (this.openBlock?.type === type) return this.openBlock.index
        this.closeOpenBlock()
        const index = this.nextIndex++
        this.openBlock = { index, type }
        this.emit('content_block_start', { type: 'content_block_start', index, content_block: initial })
        return index
    }

    writeReasoning(text) {
        if (!text) return
        const index = this.ensureBlock('thinking', { type: 'thinking', thinking: '' })
        this.emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: text } })
    }

    writeText(text) {
        if (!text) return
        const index = this.ensureBlock('text', { type: 'text', text: '' })
        this.emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } })
    }

    writeToolCall(delta) {
        const callKey = Number(delta.index || 0)
        let block = this.toolBlocks.get(callKey)
        if (!block) {
            this.closeOpenBlock()
            block = {
                index: this.nextIndex++,
                id: delta.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
                name: delta.function?.name || 'unknown'
            }
            this.toolBlocks.set(callKey, block)
            this.emit('content_block_start', {
                type: 'content_block_start',
                index: block.index,
                content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} }
            })
        } else if (delta.function?.name && block.name === 'unknown') {
            block.name = delta.function.name
        }
        if (delta.function?.arguments) {
            this.emit('content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: 'input_json_delta', partial_json: delta.function.arguments } })
        }
    }

    write(chunk) {
        this.buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        let boundary
        while ((boundary = this.buffer.indexOf('\n\n')) !== -1) {
            const frame = this.buffer.slice(0, boundary)
            this.buffer = this.buffer.slice(boundary + 2)
            this.consumeFrame(frame)
        }
        return true
    }

    consumeFrame(frame) {
        for (const line of frame.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue
            const raw = line.slice(5).trim()
            if (!raw) continue
            if (raw === '[DONE]') { this.finish(); continue }
            let chunk
            try { chunk = JSON.parse(raw) } catch (_) { continue }
            if (chunk.usage?.completion_tokens) this.outputTokens = Number(chunk.usage.completion_tokens) || 0
            const delta = chunk.choices?.[0]?.delta || {}
            if (delta.reasoning_content) this.writeReasoning(delta.reasoning_content)
            if (delta.content) this.writeText(delta.content)
            for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) this.writeToolCall(call)
        }
    }

    finish() {
        if (this.completed) return
        this.completed = true
        if (!this.started) { this.start() }
        const hasToolCalls = this.toolBlocks.size > 0
        this.closeOpenBlock()
        for (const block of this.toolBlocks.values()) {
            this.emit('content_block_stop', { type: 'content_block_stop', index: block.index })
        }
        this.emit('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: hasToolCalls ? 'tool_use' : 'end_turn', stop_sequence: null },
            usage: { output_tokens: this.outputTokens }
        })
        this.emit('message_stop', { type: 'message_stop' })
        if (!this.res.writableEnded) this.res.end()
    }

    json(payload) {
        if (this.statusCode >= 400 || payload?.error) {
            const error = payload?.error || {}
            const message = typeof error === 'string' ? error : (error.message || 'Request failed')
            this.res.status(this.statusCode >= 400 ? this.statusCode : 500).json({
                type: 'error',
                error: { type: this.statusCode >= 400 ? 'invalid_request_error' : 'api_error', message }
            })
            return this
        }

        if (this.body.stream) {
            const message = buildAnthropicMessage(payload, this.body, this.messageId)
            this.start()
            for (const [index, block] of message.content.entries()) {
                this.emit('content_block_start', { type: 'content_block_start', index, content_block: block })
                if (block.type === 'text') {
                    this.emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })
                } else if (block.type === 'thinking') {
                    this.emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } })
                } else if (block.type === 'tool_use') {
                    this.emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input || {}) } })
                }
                this.emit('content_block_stop', { type: 'content_block_stop', index })
            }
            this.emit('message_delta', { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: message.usage.output_tokens } })
            this.emit('message_stop', { type: 'message_stop' })
            this.completed = true
            if (!this.res.writableEnded) this.res.end()
            return this
        }

        this.res.status(this.statusCode).json(buildAnthropicMessage(payload, this.body, this.messageId))
        return this
    }

    end() {
        if (this.body.stream) this.finish()
        else if (!this.res.writableEnded) this.res.end()
        return this
    }
}

/**
 * 把 Anthropic /v1/messages 请求交给一个 OpenAI 格式的 provider handler。
 * @param {object} req - Express request（body 为 Anthropic 格式）
 * @param {object} res - Express response
 * @param {(req, res) => Promise<void>} handler - 例如 handleKimiChatCompletion
 */
const handleOpenAIAsAnthropic = async (req, res, handler) => {
    const body = req.body || {}
    if (!Array.isArray(body.messages) || !body.messages.length) {
        return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: 'messages 不能为空' } })
    }
    const messageId = `msg_${crypto.randomUUID().replace(/-/g, '')}`
    const adapter = new AnthropicStreamAdapter(res, body, messageId)
    const openaiBody = buildOpenAIRequest(body)
    const wrappedReq = { ...req, body: openaiBody }
    try {
        await handler(wrappedReq, adapter)
        // 非流式 handler 已经调用 adapter.json；流式 handler 会自行 end
        if (!adapter.completed && !body.stream) adapter.end()
    } catch (error) {
        logger.error('Anthropic 适配器处理失败', 'ANTHROPIC', '', error)
        if (!adapter.started) {
            res.status(Number(error?.status) || 502).json({
                type: 'error',
                error: { type: 'api_error', message: error?.message || 'Upstream error' }
            })
        } else {
            try { adapter.end() } catch (_) {}
        }
    }
}

module.exports = {
    buildOpenAIRequest,
    convertAnthropicMessages,
    convertAnthropicTools,
    convertAnthropicToolChoice,
    buildAnthropicMessage,
    AnthropicStreamAdapter,
    handleOpenAIAsAnthropic
}

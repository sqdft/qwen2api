const { generateUUID } = require('../../utils/tools.js')
const { logger } = require('../../utils/logger')
const {
    flattenAnthropicMessages,
    normalizeAnthropicTools,
    normalizeAnthropicToolChoice,
    normalizeAnthropicSystem
} = require('../../controllers/anthropic.js')
const { buildToolSystemPrompt, foldToolMessages } = require('../../utils/tool-prompt.js')
const { runZaiCompletion } = require('./controller.js')
const { stripZaiPrefix } = require('./models.js')

/**
 * z.ai 的 Anthropic Messages 端点（/v1/messages zai 分流）
 * 请求转换复用 anthropic.js 导出的辅助函数；完成核心复用 runZaiCompletion；
 * 输出为 Anthropic 事件流（message_start / content_block_* / message_delta / message_stop）。
 */

/**
 * Anthropic 请求 → OpenAI 风格 body（z.ai controller 的输入格式）
 * system/tool 提示词拼到最后一条 user 消息前（与 qwen anthropic 链路同策略）
 */
const buildZaiInternalRequest = (body) => {
    const model = body.model
    const systemText = normalizeAnthropicSystem(body.system)
    const normalizedTools = normalizeAnthropicTools(body.tools)
    const internalToolChoice = normalizeAnthropicToolChoice(body.tool_choice)

    let flat = flattenAnthropicMessages(body.messages)
    const hasTools = normalizedTools.length > 0
    if (hasTools) {
        flat = foldToolMessages(flat)
        flat = [{ role: 'system', content: buildToolSystemPrompt(normalizedTools, { tool_choice: internalToolChoice }) }, ...flat]
    }

    // system 文本并入最后一条 user 消息前缀（避免独立 system 消息被上游折叠污染）
    const prefixParts = [systemText].filter(Boolean)
    const messages = [...flat]
    if (prefixParts.length > 0 && messages.length > 0) {
        const last = messages[messages.length - 1]
        const prefix = prefixParts.join('\n\n')
        if (typeof last.content === 'string') {
            last.content = `${prefix}\n\n${last.content}`
        } else if (Array.isArray(last.content)) {
            const textIdx = last.content.findIndex(c => c && c.type === 'text')
            if (textIdx >= 0) last.content[textIdx].text = `${prefix}\n\n${last.content[textIdx].text || ''}`
            else last.content.unshift({ type: 'text', text: prefix })
        }
    }

    return {
        model,
        messages,
        stream: !!body.stream,
        tools: hasTools ? body.tools : undefined,
        tool_choice: internalToolChoice,
        enable_thinking: !(body.thinking && body.thinking.type === 'disabled'),
        reasoning_effort: body.thinking?.budget_tokens >= 8000 ? 'max' : undefined
    }
}

const writeEvent = (res, event) => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
}

/**
 * /v1/messages zai 分流入口
 */
const handleZaiAnthropicMessages = async (req, res) => {
    try {
        const body = req.body || {}
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
            return res.status(400).json({
                type: 'error',
                error: { type: 'invalid_request_error', message: 'messages 不能为空' }
            })
        }

        const internal = buildZaiInternalRequest(body)
        const messageId = `msg_${generateUUID().replace(/-/g, '').slice(0, 24)}`
        const stream = internal.stream === true

        if (!stream) {
            const outcome = await runZaiCompletion(internal)
            const contentBlocks = []
            if (outcome.reasoning) contentBlocks.push({ type: 'thinking', thinking: outcome.reasoning })
            if (outcome.content) contentBlocks.push({ type: 'text', text: outcome.content })
            for (const call of outcome.toolCalls) {
                let input = {}
                try { input = JSON.parse(call.function?.arguments || '{}') } catch (_) { /* keep {} */ }
                contentBlocks.push({ type: 'tool_use', id: call.id, name: call.function?.name, input })
            }
            if (contentBlocks.length === 0) contentBlocks.push({ type: 'text', text: '' })

            return res.json({
                id: messageId,
                type: 'message',
                role: 'assistant',
                model: outcome.model,
                content: contentBlocks,
                stop_reason: outcome.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
                stop_sequence: null,
                usage: {
                    input_tokens: outcome.usage.prompt_tokens,
                    output_tokens: outcome.usage.completion_tokens
                }
            })
        }

        // 流式：Anthropic 事件序列
        res.set({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        })
        writeEvent(res, { type: 'ping' })
        writeEvent(res, {
            type: 'message_start',
            message: {
                id: messageId,
                type: 'message',
                role: 'assistant',
                model: stripZaiPrefix(body.model),
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 0, output_tokens: 0 }
            }
        })

        // block 序号分配：thinking / text / tool_use 依到达顺序开启
        let nextIndex = 0
        let openIndex = -1
        const closeOpenBlock = () => {
            if (openIndex >= 0) {
                writeEvent(res, { type: 'content_block_stop', index: openIndex })
                openIndex = -1
            }
        }
        const openBlock = (block) => {
            closeOpenBlock()
            openIndex = nextIndex++
            writeEvent(res, { type: 'content_block_start', index: openIndex, content_block: block })
            return openIndex
        }

        let outputTokens = 0
        const outcome = await runZaiCompletion(internal, {
            onReasoning: text => {
                if (openIndex < 0 || text) {
                    if (openIndex < 0) openBlock({ type: 'thinking', thinking: '' })
                    writeEvent(res, { type: 'content_block_delta', index: openIndex, delta: { type: 'thinking_delta', thinking: text } })
                }
            },
            onContent: text => {
                if (openIndex < 0) openBlock({ type: 'text', text: '' })
                writeEvent(res, { type: 'content_block_delta', index: openIndex, delta: { type: 'text_delta', text } })
            },
            onToolCalls: calls => {
                for (const call of calls) {
                    const index = openBlock({ type: 'tool_use', id: call.id, name: call.function?.name, input: {} })
                    const args = call.function?.arguments || '{}'
                    // 单块完整下发（Anthropic 客户端按 partial_json 累积，整块合法）
                    writeEvent(res, { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: args } })
                }
            }
        })

        closeOpenBlock()
        outputTokens = outcome.usage.completion_tokens
        writeEvent(res, {
            type: 'message_delta',
            delta: {
                stop_reason: outcome.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
                stop_sequence: null
            },
            usage: { output_tokens: outputTokens }
        })
        writeEvent(res, { type: 'message_stop' })
        res.end()
    } catch (error) {
        logger.error('z.ai Anthropic Messages 处理错误', 'ZAI', '', error)
        const status = Number(error?.status) || 500
        if (!res.headersSent) {
            res.status(status).json({
                type: 'error',
                error: {
                    type: status >= 500 ? 'api_error' : 'invalid_request_error',
                    message: error?.message || 'Service error'
                }
            })
        } else {
            try { res.end() } catch (_) { /* 已关闭 */ }
        }
    }
}

module.exports = {
    handleZaiAnthropicMessages
}

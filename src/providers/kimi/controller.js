const express = require('express')
const crypto = require('crypto')
const { complete } = require('./client.js')
const { logger } = require('../../utils/logger')
const { abortOnClientClose } = require('../../utils/abort.js')

const isKimiModel = model => /^kimi(?::|-)/i.test(String(model || ''))
const setStreamHeaders = res => res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
const errorBody = error => ({ error: { message: error?.message || 'Kimi upstream error', type: Number(error?.status) >= 500 ? 'server_error' : 'invalid_request_error', code: 'KIMI_ERROR' } })
const promptTokens = messages => Math.ceil(JSON.stringify(messages || []).length / 4)

/** OpenAI 规范分片：先发 name + 空 arguments 头块，随后 arguments 切片（与 qwen/zai 链路一致） */
const toolCallChunksOf = call => {
    const chunks = [{ tool_calls: [{ index: call.index, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }] }]
    const args = call.function.arguments || ''
    for (let offset = 0; offset < args.length; offset += 32) {
        chunks.push({ tool_calls: [{ index: call.index, function: { arguments: args.slice(offset, offset + 32) } }] })
    }
    return chunks
}

const handleKimiChatCompletion = async (req, res) => {
    const raw = req.body || {}; const stream = raw.stream === true || raw.stream === 'true'; const id = `chatcmpl-${crypto.randomUUID()}`; const created = Math.floor(Date.now() / 1000)
    if (!Array.isArray(raw.messages) || !raw.messages.length) return res.status(400).json({ error: { message: 'messages 不能为空', type: 'invalid_request_error' } })
    try {
        if (!stream) {
            const outcome = await complete(raw)
            const usage = { prompt_tokens: promptTokens(raw.messages), completion_tokens: Math.ceil((outcome.content.length + outcome.reasoning.length) / 4) }
            usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
            const message = { role: 'assistant', content: outcome.toolCalls.length > 0 && !outcome.content ? null : (outcome.content || null) }
            if (outcome.reasoning) message.reasoning_content = outcome.reasoning
            if (outcome.toolCalls.length > 0) message.tool_calls = outcome.toolCalls
            return res.json({ id, object: 'chat.completion', created, model: outcome.model, choices: [{ index: 0, message, finish_reason: outcome.finishReason }], usage })
        }
        setStreamHeaders(res)
        const write = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: raw.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
        const outcome = await complete(raw, {
            // 下游断开即取消上游，避免白跑完整个生成过程
            signal: abortOnClientClose(res),
            onDelta: delta => write(delta.type === 'reasoning' ? { reasoning_content: delta.text } : { content: delta.text }),
            onToolCalls: calls => { for (const call of calls) for (const delta of toolCallChunksOf(call)) write(delta) }
        })
        write({}, outcome.finishReason)
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: outcome.model, choices: [], usage: { prompt_tokens: promptTokens(raw.messages), completion_tokens: Math.ceil((outcome.content.length + outcome.reasoning.length) / 4), total_tokens: promptTokens(raw.messages) + Math.ceil((outcome.content.length + outcome.reasoning.length) / 4) } })}\n\n`)
        res.write('data: [DONE]\n\n'); return res.end()
    } catch (error) {
        // 下游主动断开是正常操作，不该记成错误日志，也不必再写响应
        if (error?.name === 'AbortError' || /下游客户端已断开/.test(String(error?.message || ''))) {
            logger.info('客户端已断开，Kimi 上游请求已取消', 'KIMI')
            try { res.end() } catch (_) {}
            return
        }
        logger.error('Kimi 聊天处理错误', 'KIMI', '', error)
        if (!res.headersSent) return res.status(Number(error.status) || 502).json(errorBody(error))
        try { res.end() } catch (_) {}
    }
}

module.exports = { isKimiModel, handleKimiChatCompletion }

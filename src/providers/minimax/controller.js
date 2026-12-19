const express = require('express')
const crypto = require('crypto')
const { complete } = require('./client.js')
const { logger } = require('../../utils/logger')
const { abortOnClientClose } = require('../../utils/abort.js')

const isMinimaxModel = model => /^minimax(?::|-)/i.test(String(model || ''))
// 流式保活心跳间隔：下游空闲超时普遍 60-120s，取 15s 留足余量
const HEARTBEAT_INTERVAL_MS = Number(process.env.MINIMAX_STREAM_HEARTBEAT_MS || 15000)
const setStreamHeaders = res => res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
const errorBody = error => ({ error: { message: error?.message || 'MiniMax upstream error', type: Number(error?.status) >= 500 ? 'server_error' : 'invalid_request_error', code: 'MINIMAX_ERROR' } })
const promptTokens = messages => Math.ceil(JSON.stringify(messages || []).length / 4)

/** OpenAI 规范分片：先发 name + 空 arguments 头块，随后 arguments 切片（与 qwen/kimi/zai 链路一致） */
const toolCallChunksOf = call => {
    const chunks = [{ tool_calls: [{ index: call.index, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }] }]
    const args = call.function.arguments || ''
    for (let offset = 0; offset < args.length; offset += 32) {
        chunks.push({ tool_calls: [{ index: call.index, function: { arguments: args.slice(offset, offset + 32) } }] })
    }
    return chunks
}

const handleMinimaxChatCompletion = async (req, res) => {
    const raw = req.body || {}; const stream = raw.stream === true || raw.stream === 'true'; const id = `chatcmpl-${crypto.randomUUID()}`; const created = Math.floor(Date.now() / 1000)
    if (!Array.isArray(raw.messages) || !raw.messages.length) return res.status(400).json({ error: { message: 'messages 不能为空', type: 'invalid_request_error' } })
    try {
        if (!stream) {
            const outcome = await complete(raw)
            const usage = { prompt_tokens: promptTokens(raw.messages), completion_tokens: Math.ceil(outcome.content.length / 4) }
            usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
            const message = { role: 'assistant', content: outcome.toolCalls.length > 0 && !outcome.content ? null : (outcome.content || null) }
            if (outcome.toolCalls.length > 0) message.tool_calls = outcome.toolCalls
            return res.json({ id, object: 'chat.completion', created, model: outcome.model, choices: [{ index: 0, message, finish_reason: outcome.finishReason }], usage })
        }
        setStreamHeaders(res)
        let lastWrite = Date.now()
        const write = (delta, finish_reason = null) => {
            lastWrite = Date.now()
            res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: raw.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
        }
        // 心跳必须挂在 SSE 出口、从请求开始就计时：上游在「建会话 + 思考」阶段可以
        // 长时间连响应头都不返回（实测出现过 128s 才首字节），此时流读取逻辑尚未开始，
        // 下游按空闲超时（如 120s）会直接判死。注释行不污染正文，仅用于重置下游计时器。
        const heartbeat = setInterval(() => {
            if (Date.now() - lastWrite < HEARTBEAT_INTERVAL_MS) return
            lastWrite = Date.now()
            try { res.write(': keepalive\n\n') } catch (_) {}
        }, Math.min(HEARTBEAT_INTERVAL_MS, 5000))
        let outcome
        // 下游断开（客户端超时/取消）时取消上游请求，避免白跑完整个生成过程并占用账号并发槽
        const upstreamSignal = abortOnClientClose(res)
        try {
            outcome = await complete(raw, {
                signal: upstreamSignal,
                onDelta: delta => {
                    // client 层的静默期心跳：只写注释行，不参与正文
                    if (delta.type === 'heartbeat') { lastWrite = Date.now(); try { res.write(': keepalive\n\n') } catch (_) {} return }
                    write({ content: delta.text })
                },
                onToolCalls: calls => { for (const call of calls) for (const delta of toolCallChunksOf(call)) write(delta) }
            })
        } finally {
            clearInterval(heartbeat)
        }
        write({}, outcome.finishReason)
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: outcome.model, choices: [], usage: { prompt_tokens: promptTokens(raw.messages), completion_tokens: Math.ceil(outcome.content.length / 4), total_tokens: promptTokens(raw.messages) + Math.ceil(outcome.content.length / 4) } })}\n\n`)
        res.write('data: [DONE]\n\n'); return res.end()
    } catch (error) {
        // 下游主动断开是正常操作，不该记成错误日志，也不必再写响应
        if (error?.name === 'AbortError' || /下游客户端已断开/.test(String(error?.message || ''))) {
            logger.info('客户端已断开，MiniMax 上游请求已取消', 'MINIMAX')
            try { res.end() } catch (_) {}
            return
        }
        logger.error('MiniMax 聊天处理错误', 'MINIMAX', '', error)
        if (!res.headersSent) return res.status(Number(error.status) || 502).json(errorBody(error))
        try { res.end() } catch (_) {}
    }
}

module.exports = { isMinimaxModel, handleMinimaxChatCompletion }

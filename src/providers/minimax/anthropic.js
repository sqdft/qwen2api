const crypto = require('crypto')
const { complete } = require('./client.js')

const isMinimaxModel = model => /^minimax(?::|-)/i.test(String(model || ''))
const inputTokens = body => Math.ceil(JSON.stringify(body?.messages || []).length / 4)
const outputTokens = text => Math.ceil(String(text || '').length / 4)

const handleMinimaxAnthropicMessages = async (req, res) => {
    const body = req.body || {}
    if (!Array.isArray(body.messages) || !body.messages.length) return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: 'messages 不能为空' } })
    const systemMessages = body.system ? [{ role: 'system', content: body.system }] : []
    const raw = { ...body, model: body.model || 'minimax-m3', messages: [...systemMessages, ...body.messages], enable_thinking: body.thinking?.type !== 'disabled' }
    const id = `msg_${crypto.randomUUID().replace(/-/g, '')}`
    try {
        if (!body.stream) {
            const result = await complete(raw)
            return res.json({ id, type: 'message', role: 'assistant', model: result.model, content: [{ type: 'text', text: result.content || '' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: inputTokens(body), output_tokens: outputTokens(result.content) } })
        }
        res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        send('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: raw.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens(body), output_tokens: 0 } } })
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        const result = await complete(raw, { onDelta: delta => { if (delta.type === 'content' && delta.text) send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta.text } }) } })
        send('content_block_stop', { type: 'content_block_stop', index: 0 })
        send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens(result.content) } })
        send('message_stop', { type: 'message_stop' }); return res.end()
    } catch (error) { if (!res.headersSent) return res.status(Number(error.status) || 502).json({ type: 'error', error: { type: 'api_error', message: error.message } }); try { res.end() } catch (_) {} }
}
module.exports = { isMinimaxModel, handleMinimaxAnthropicMessages }

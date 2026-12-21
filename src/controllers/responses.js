const { generateUUID } = require('../utils/tools.js')
const { logger } = require('../utils/logger')

const textFromContent = (content) => {
  if (typeof content === 'string') return content
  if (content == null) return ''
  if (!Array.isArray(content)) return typeof content === 'object' ? JSON.stringify(content) : String(content)

  return content.map((part) => {
    if (typeof part === 'string') return part
    if (!part || typeof part !== 'object') return ''
    if (typeof part.text === 'string') return part.text
    if (typeof part.output_text === 'string') return part.output_text
    if (typeof part.input_text === 'string') return part.input_text
    return ''
  }).filter(Boolean).join('\n')
}

const contentToChat = (content) => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return textFromContent(content)

  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push({ type: 'text', text: part })
      continue
    }
    if (!part || typeof part !== 'object') continue

    if (['input_text', 'output_text', 'text'].includes(part.type) || typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text || '' })
      continue
    }

    if (part.type === 'input_image' || part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
      if (url) parts.push({ type: 'image_url', image_url: { url } })
      continue
    }

    if (part.type === 'input_file') {
      const label = part.filename || part.file_id || part.file_url || 'file'
      parts.push({ type: 'text', text: `[附件: ${label}]` })
    }
  }

  if (parts.length === 0) return ''
  if (parts.every(part => part.type === 'text')) return parts.map(part => part.text).join('\n')
  return parts
}

const normalizeToolOutput = (output) => {
  if (typeof output === 'string') return output
  if (output == null) return ''
  if (Array.isArray(output)) return textFromContent(output)
  return JSON.stringify(output)
}

const convertResponsesInput = (input, instructions = '') => {
  const messages = []
  if (instructions) messages.push({ role: 'system', content: instructions })

  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input })
    return messages
  }

  for (const item of Array.isArray(input) ? input : []) {
    if (!item || typeof item !== 'object') continue

    if (item.type === 'message' || (!item.type && item.role)) {
      const role = item.role === 'developer' ? 'system' : (item.role || 'user')
      messages.push({ role, content: contentToChat(item.content) })
      continue
    }

    if (item.type === 'function_call') {
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: item.call_id || item.id || `call_${generateUUID().replace(/-/g, '').slice(0, 24)}`,
          type: 'function',
          function: { name: item.name, arguments: item.arguments || '{}' }
        }]
      })
      continue
    }

    if (item.type === 'custom_tool_call') {
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: item.call_id || item.id || `call_${generateUUID().replace(/-/g, '').slice(0, 24)}`,
          type: 'function',
          function: {
            name: item.name,
            arguments: JSON.stringify({ input: item.input || '' })
          }
        }]
      })
      continue
    }

    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id,
        content: normalizeToolOutput(item.output)
      })
    }
  }

  if (messages.length === 0) messages.push({ role: 'user', content: '' })
  return messages
}

const convertResponsesTools = (tools) => {
  const chatTools = []
  const customToolNames = new Set()

  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool !== 'object' || !tool.name) continue

    if (tool.type === 'function') {
      chatTools.push({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description || '',
          parameters: tool.parameters || { type: 'object', properties: {} },
          ...(tool.strict !== undefined ? { strict: tool.strict } : {})
        }
      })
      continue
    }

    if (tool.type === 'custom') {
      customToolNames.add(tool.name)
      chatTools.push({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description || 'Execute the custom tool with the supplied text input.',
          parameters: {
            type: 'object',
            properties: { input: { type: 'string', description: 'Raw input for the custom tool.' } },
            required: ['input']
          }
        }
      })
    }
  }

  return { chatTools, customToolNames }
}

const convertToolChoice = (choice) => {
  if (!choice || typeof choice === 'string') return choice || 'auto'
  if (choice.type === 'function' && choice.name) {
    return { type: 'function', function: { name: choice.name } }
  }
  if (choice.type === 'custom' && choice.name) {
    return { type: 'function', function: { name: choice.name } }
  }
  return 'auto'
}

const prepareResponsesRequest = (req, res, next) => {
  try {
    const source = req.body || {}
    if (!source.model) {
      return res.status(400).json({ error: { message: 'model is required', type: 'invalid_request_error', param: 'model' } })
    }

    const { chatTools, customToolNames } = convertResponsesTools(source.tools)
    const stream = source.stream === true || source.stream === 'true'

    req.responsesMeta = {
      id: `resp_${generateUUID().replace(/-/g, '')}`,
      createdAt: Math.floor(Date.now() / 1000),
      model: source.model,
      stream,
      instructions: source.instructions || '',
      customToolNames,
      original: source
    }

    req.body = {
      model: source.model,
      messages: convertResponsesInput(source.input, source.instructions),
      stream,
      tools: chatTools,
      tool_choice: convertToolChoice(source.tool_choice),
      enable_thinking: source.reasoning?.effort && source.reasoning.effort !== 'none'
    }
    next()
  } catch (error) {
    logger.error('Responses 请求转换失败', 'RESPONSES', '', error)
    res.status(400).json({ error: { message: error.message || 'Invalid Responses request', type: 'invalid_request_error' } })
  }
}

const mapUsage = (usage = {}) => ({
  input_tokens: Math.max(0, usage.prompt_tokens || usage.input_tokens || 0),
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: Math.max(0, usage.completion_tokens || usage.output_tokens || 0),
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: Math.max(0, usage.total_tokens || 0)
})

const buildOutputItems = (message = {}, meta) => {
  const items = []
  const reasoning = message.reasoning_content || ''
  if (reasoning) {
    items.push({
      id: `rs_${generateUUID().replace(/-/g, '')}`,
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: reasoning }],
      encrypted_content: null
    })
  }

  if (message.content) {
    items.push({
      id: `msg_${generateUUID().replace(/-/g, '')}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: message.content, annotations: [], logprobs: [] }]
    })
  }

  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const name = call.function?.name || 'unknown'
    const args = call.function?.arguments || '{}'
    const callId = call.id || `call_${generateUUID().replace(/-/g, '').slice(0, 24)}`
    if (meta.customToolNames.has(name)) {
      let input = args
      try { input = JSON.parse(args)?.input ?? args } catch (_) { /* keep raw arguments */ }
      items.push({
        id: `ctc_${generateUUID().replace(/-/g, '')}`,
        type: 'custom_tool_call',
        status: 'completed',
        call_id: callId,
        name,
        input: typeof input === 'string' ? input : JSON.stringify(input)
      })
    } else {
      items.push({
        id: `fc_${generateUUID().replace(/-/g, '')}`,
        type: 'function_call',
        status: 'completed',
        call_id: callId,
        name,
        arguments: args
      })
    }
  }

  return items
}

const buildResponseObject = (chatResponse, meta) => {
  const message = chatResponse?.choices?.[0]?.message || {}
  const output = buildOutputItems(message, meta)
  const usage = mapUsage(chatResponse?.usage)
  if (!usage.total_tokens) usage.total_tokens = usage.input_tokens + usage.output_tokens

  return {
    id: meta.id,
    object: 'response',
    created_at: meta.createdAt,
    completed_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    error: null,
    incomplete_details: null,
    instructions: meta.instructions || null,
    model: meta.model,
    output,
    output_text: message.content || '',
    parallel_tool_calls: meta.original.parallel_tool_calls !== false,
    previous_response_id: null,
    reasoning: meta.original.reasoning || null,
    store: false,
    temperature: meta.original.temperature ?? null,
    text: meta.original.text || { format: { type: 'text' } },
    tool_choice: meta.original.tool_choice || 'auto',
    tools: meta.original.tools || [],
    top_p: meta.original.top_p ?? null,
    truncation: meta.original.truncation || 'disabled',
    usage
  }
}

const normalizeError = (payload, statusCode = 500) => {
  if (payload?.error && typeof payload.error === 'object') return payload
  const message = typeof payload?.error === 'string' ? payload.error : (payload?.message || 'Request failed')
  return { error: { message, type: statusCode >= 500 ? 'server_error' : 'invalid_request_error' } }
}

class ResponsesResponseAdapter {
  constructor(res, meta) {
    this.res = res
    this.meta = meta
    this.statusCode = 200
    this.buffer = ''
    this.sequence = 0
    this.completed = false
    this.streamStarted = false
    this.outputText = ''
    this.reasoningText = ''
    this.usage = mapUsage()
    this.toolCalls = new Map()
  }

  get headersSent() { return this.streamStarted }
  set() { return this }
  setHeader(name, value) { if (!this.streamStarted) this.res.setHeader(name, value); return this }
  status(code) { this.statusCode = code; return this }

  json(payload) {
    if (this.meta.stream) {
      if (this.statusCode >= 400 || payload?.error) return this.fail(payload)
      const response = buildResponseObject(payload, this.meta)
      this.emitCompletedResponse(response)
      return this
    }

    if (this.statusCode >= 400 || payload?.error) {
      this.res.status(this.statusCode >= 400 ? this.statusCode : 500).json(normalizeError(payload, this.statusCode))
      return this
    }
    this.res.status(this.statusCode).json(buildResponseObject(payload, this.meta))
    return this
  }

  startStream() {
    if (this.streamStarted) return
    this.streamStarted = true
    this.res.status(this.statusCode)
    this.res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
    if (typeof this.res.flushHeaders === 'function') this.res.flushHeaders()

    this.emit('response.created', {
      response: { id: this.meta.id, object: 'response', created_at: this.meta.createdAt, status: 'in_progress', model: this.meta.model, output: [] }
    })
  }

  emit(type, payload = {}) {
    this.startStream()
    const event = { type, sequence_number: this.sequence++, ...payload }
    this.res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`)
  }

  write(chunk) {
    this.buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    let boundary
    while ((boundary = this.buffer.indexOf('\n\n')) !== -1) {
      const frame = this.buffer.slice(0, boundary)
      this.buffer = this.buffer.slice(boundary + 2)
      this.consumeChatFrame(frame)
    }
    return true
  }

  consumeChatFrame(frame) {
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload) continue
      if (payload === '[DONE]') {
        this.finishStream()
        continue
      }

      let chunk
      try { chunk = JSON.parse(payload) } catch (_) { continue }
      if (chunk.usage) {
        this.usage = mapUsage(chunk.usage)
        if (!this.usage.total_tokens) this.usage.total_tokens = this.usage.input_tokens + this.usage.output_tokens
      }

      const choice = chunk.choices?.[0]
      const delta = choice?.delta || {}
      if (delta.content) {
        this.outputText += delta.content
        this.emit('response.output_text.delta', { delta: delta.content })
      }
      if (delta.reasoning_content) this.reasoningText += delta.reasoning_content

      for (const callDelta of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const index = callDelta.index || 0
        const current = this.toolCalls.get(index) || {
          id: callDelta.id || `call_${generateUUID().replace(/-/g, '').slice(0, 24)}`,
          name: '',
          arguments: ''
        }
        if (callDelta.id) current.id = callDelta.id
        if (callDelta.function?.name) current.name = callDelta.function.name
        if (callDelta.function?.arguments) current.arguments += callDelta.function.arguments
        this.toolCalls.set(index, current)
      }
    }
  }

  finishStream() {
    if (this.completed) return
    const output = []

    if (this.reasoningText) {
      output.push({
        id: `rs_${generateUUID().replace(/-/g, '')}`,
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: this.reasoningText }],
        encrypted_content: null
      })
    }

    if (this.outputText) {
      const item = {
        id: `msg_${generateUUID().replace(/-/g, '')}`,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: this.outputText }]
      }
      output.push(item)
      this.emit('response.output_item.done', { output_index: output.length - 1, item })
    }

    for (const call of [...this.toolCalls.values()]) {
      const name = call.name || 'unknown'
      let item
      if (this.meta.customToolNames.has(name)) {
        let input = call.arguments
        try { input = JSON.parse(call.arguments || '{}')?.input ?? call.arguments } catch (_) { /* keep raw arguments */ }
        item = {
          id: `ctc_${generateUUID().replace(/-/g, '')}`,
          type: 'custom_tool_call',
          status: 'completed',
          call_id: call.id,
          name,
          input: typeof input === 'string' ? input : JSON.stringify(input)
        }
      } else {
        item = {
          id: `fc_${generateUUID().replace(/-/g, '')}`,
          type: 'function_call',
          status: 'completed',
          call_id: call.id,
          name,
          arguments: call.arguments || '{}'
        }
      }
      output.push(item)
      this.emit('response.output_item.done', { output_index: output.length - 1, item })
    }

    const response = {
      id: this.meta.id,
      object: 'response',
      created_at: this.meta.createdAt,
      completed_at: Math.floor(Date.now() / 1000),
      status: 'completed',
      model: this.meta.model,
      output,
      usage: this.usage,
      end_turn: true
    }
    this.emit('response.completed', { response })
    this.completed = true
  }

  emitCompletedResponse(response) {
    this.startStream()
    for (const [index, item] of response.output.entries()) {
      if (item.type === 'message') {
        const text = item.content?.find(part => part.type === 'output_text')?.text || ''
        if (text) this.emit('response.output_text.delta', { delta: text })
      }
      this.emit('response.output_item.done', { output_index: index, item })
    }
    this.emit('response.completed', { response: { ...response, end_turn: true } })
    this.completed = true
    this.res.end()
  }

  fail(payload) {
    const error = normalizeError(payload, this.statusCode).error
    if (!this.streamStarted) {
      this.res.status(this.statusCode >= 400 ? this.statusCode : 500).json({ error })
      return this
    }
    this.emit('response.failed', {
      response: { id: this.meta.id, object: 'response', status: 'failed', error }
    })
    this.completed = true
    this.res.end()
    return this
  }

  end() {
    if (this.meta.stream) {
      if (!this.completed) this.finishStream()
      if (!this.res.writableEnded) this.res.end()
    } else if (!this.res.writableEnded) {
      this.res.end()
    }
    return this
  }
}

const handleResponses = async (req, res) => {
  const { handleChatCompletion } = require('./chat.js')
  const adapter = new ResponsesResponseAdapter(res, req.responsesMeta)
  try {
    await handleChatCompletion(req, adapter)
  } catch (error) {
    logger.error('Responses 处理失败', 'RESPONSES', '', error)
    adapter.status(500).json({ error: 'Responses service error' })
  }
}

module.exports = {
  convertResponsesInput,
  convertResponsesTools,
  convertToolChoice,
  prepareResponsesRequest,
  buildResponseObject,
  ResponsesResponseAdapter,
  handleResponses
}

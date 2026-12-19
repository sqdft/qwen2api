const test = require('node:test')
const assert = require('node:assert/strict')
const { Readable } = require('node:stream')
const {
  getChoiceDelta,
  createUpstreamDeltaNormalizer
} = require('../src/utils/chat-helpers.js')
const { handleNonStreamResponse } = require('../src/controllers/chat.js')

const createSseStream = (...payloads) => Readable.from(
  payloads.map(payload => Buffer.from(`data: ${JSON.stringify(payload)}\n\n`, 'utf8'))
)

const createResponseMock = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code
    return this
  },
  json(body) {
    this.body = body
    return this
  }
})

test('normalizes delta content without phase as an answer', () => {
  const normalize = createUpstreamDeltaNormalizer()
  assert.deepEqual(normalize({ content: 'hello' }), {
    phase: 'answer',
    content: 'hello'
  })
})

test('extracts complete message and legacy text choices', () => {
  assert.deepEqual(getChoiceDelta({
    message: { role: 'assistant', content: 'complete' }
  }), { role: 'assistant', content: 'complete' })

  assert.deepEqual(getChoiceDelta({ text: 'legacy' }), {
    phase: 'answer',
    content: 'legacy'
  })

  assert.deepEqual(getChoiceDelta({
    delta: {},
    message: { role: 'assistant', content: 'message fallback' }
  }), { role: 'assistant', content: 'message fallback' })
})

test('normalizes reasoning_content and content arrays', () => {
  const normalize = createUpstreamDeltaNormalizer()
  assert.deepEqual(normalize({ reasoning_content: 'thinking' }), {
    phase: 'think',
    content: 'thinking'
  })
  assert.deepEqual(normalize({
    content: [
      { type: 'text', text: 'hello ' },
      { type: 'text', text: 'world' }
    ]
  }), {
    phase: 'answer',
    content: 'hello world'
  })
})

test('keeps thinking_summary cumulative de-duplication', () => {
  const normalize = createUpstreamDeltaNormalizer()
  const first = {
    phase: 'thinking_summary',
    extra: { summary_thought: { content: ['one', 'two'] } }
  }
  const second = {
    phase: 'thinking_summary',
    extra: { summary_thought: { content: ['one', 'two', 'three'] } }
  }

  assert.deepEqual(normalize(first), { phase: 'think', content: 'one\ntwo' })
  assert.deepEqual(normalize(second), { phase: 'think', content: 'three' })
})

test('non-stream handler accepts a complete message choice and returns string content', async () => {
  const stream = createSseStream({
    choices: [{
      message: { role: 'assistant', content: 'compatible response' },
      finish_reason: 'stop'
    }]
  })
  const res = createResponseMock()

  await handleNonStreamResponse(
    res,
    stream,
    false,
    false,
    'qwen3.8-max',
    { messages: [{ role: 'user', content: 'test' }] }
  )

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.choices[0].message.content, 'compatible response')
  assert.equal(typeof res.body.choices[0].message.content, 'string')
})

test('non-stream handler promotes reasoning-only output to message.content', async () => {
  const stream = createSseStream({
    choices: [{ delta: { reasoning_content: 'reasoning fallback' } }]
  })
  const res = createResponseMock()

  await handleNonStreamResponse(
    res,
    stream,
    true,
    false,
    'qwen3.8-max',
    { messages: [{ role: 'user', content: 'test' }] }
  )

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.choices[0].message.content, 'reasoning fallback')
  assert.equal(res.body.choices[0].message.reasoning_content, undefined)
})

test('non-stream handler returns an explicit 502 for a truly empty upstream response', async () => {
  const stream = createSseStream({
    choices: [{ delta: {}, finish_reason: 'stop' }]
  })
  const res = createResponseMock()

  await handleNonStreamResponse(
    res,
    stream,
    false,
    false,
    'qwen3.8-max',
    { messages: [{ role: 'user', content: 'test' }] }
  )

  assert.equal(res.statusCode, 502)
  assert.equal(res.body.error.code, 'UPSTREAM_EMPTY_RESPONSE')
  assert.match(res.body.error.message, /\u7a7a\u5185\u5bb9/u)
})

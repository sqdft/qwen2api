const test = require('node:test')
const assert = require('node:assert/strict')

const loadModule = () => import('../public/src/utils/chat-display.js')

test('parses generated image markdown and preserves surrounding text', async () => {
  const { parseMessageContent } = await loadModule()
  const parts = parseMessageContent('前言\n![image](https://cdn.example.com/output/cat.png?key=abc)\n说明')
  assert.deepEqual(parts.map(part => part.type), ['text', 'image', 'text'])
  assert.equal(parts[1].url, 'https://cdn.example.com/output/cat.png?key=abc')
  assert.match(parts[2].text, /说明/)
})

test('renders video markdown as video media', async () => {
  const { parseMessageContent } = await loadModule()
  const parts = parseMessageContent('[视频](https://cdn.example.com/output/demo.mp4?token=1)')
  assert.equal(parts.length, 1)
  assert.equal(parts[0].type, 'video')
})

test('blocks Qwen captcha URLs instead of loading them as media', async () => {
  const { parseMessageContent } = await loadModule()
  const parts = parseMessageContent('![image](https://chat.qwen.ai/api/v2/chat/completions/punish?action=captcha&x5secdata=abc)')
  assert.equal(parts.length, 1)
  assert.equal(parts[0].type, 'blocked')
  assert.equal('url' in parts[0], false)
})

test('does not turn normal markdown links into media', async () => {
  const { parseMessageContent } = await loadModule()
  const source = '[官网](https://chat.qwen.ai/)'
  assert.deepEqual(parseMessageContent(source), [{ type: 'text', text: source }])
})

test('maps detected model metadata without creating aliases', async () => {
  const { mapChatModelOption } = await loadModule()
  const model = mapChatModelOption({
    id: 'qwen3.8-max',
    name: 'Qwen3.8-Max',
    info: {
      meta: {
        chat_type: ['t2t', 't2i', 't2v'],
        abilities: { thinking: true }
      }
    }
  })

  assert.equal(model.value, 'qwen3.8-max')
  assert.equal(model.label, 'Qwen3.8-Max')
  assert.deepEqual(model.chatTypes, ['t2t', 't2i', 't2v'])
  assert.equal(model.supportsThinking, true)
  assert.equal('isAlias' in model, false)
  assert.equal('upstreamId' in model, false)
})

test('structured SSE errors reach the chat page instead of becoming an empty answer', async () => {
  const { parseChatStreamPayload } = await loadModule()
  assert.throws(() => parseChatStreamPayload(JSON.stringify({ error: { message: '请求超时', code: 'ZAI_COMPLETION_TIMEOUT' } })),
    error => error.message === '请求超时' && error.code === 'ZAI_COMPLETION_TIMEOUT')
  assert.equal(parseChatStreamPayload('[DONE]'), null)
  assert.equal(parseChatStreamPayload('keepalive'), null)
  assert.deepEqual(parseChatStreamPayload('{"choices":[]}'), { choices: [] })
})

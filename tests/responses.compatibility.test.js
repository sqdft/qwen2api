const test = require('node:test')
const assert = require('node:assert/strict')

const {
  convertResponsesInput,
  convertResponsesTools,
  convertToolChoice,
  buildResponseObject
} = require('../src/controllers/responses.js')

test('Responses input converts messages and tool results to Chat Completions format', () => {
  const messages = convertResponsesInput([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'file body' }
  ], 'You are a coding agent')

  assert.equal(messages[0].role, 'system')
  assert.equal(messages[1].content, 'hello')
  assert.equal(messages[2].tool_calls[0].function.name, 'read_file')
  assert.equal(messages[3].role, 'tool')
  assert.equal(messages[3].content, 'file body')
})

test('Responses function and custom tools convert to prompt-compatible function tools', () => {
  const { chatTools, customToolNames } = convertResponsesTools([
    { type: 'function', name: 'read_file', description: 'Read a file', parameters: { type: 'object' } },
    { type: 'custom', name: 'apply_patch', description: 'Apply patch text' }
  ])

  assert.equal(chatTools.length, 2)
  assert.equal(chatTools[0].function.name, 'read_file')
  assert.equal(chatTools[1].function.parameters.properties.input.type, 'string')
  assert.equal(customToolNames.has('apply_patch'), true)
  assert.deepEqual(convertToolChoice({ type: 'function', name: 'read_file' }), {
    type: 'function', function: { name: 'read_file' }
  })
})

test('Chat completion response converts to a Responses API object', () => {
  const meta = {
    id: 'resp_test', createdAt: 1, model: 'qwen3-coder-plus', instructions: '',
    customToolNames: new Set(), original: {}
  }
  const result = buildResponseObject({
    choices: [{ message: { role: 'assistant', content: 'done' } }],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
  }, meta)

  assert.equal(result.object, 'response')
  assert.equal(result.status, 'completed')
  assert.equal(result.output[0].type, 'message')
  assert.equal(result.output[0].content[0].text, 'done')
  assert.equal(result.usage.input_tokens, 10)
})

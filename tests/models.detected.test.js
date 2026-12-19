const test = require('node:test')
const assert = require('node:assert/strict')
const { buildDetectedModelList } = require('../src/utils/model-list.js')

test('returns only unique models detected by the upstream API', () => {
  const input = [
    { id: 'qwen3.8-max', name: 'Qwen3.8-Max', info: { meta: { chat_type: ['t2t', 't2i'] } } },
    { id: 'qwen3-vl-plus', name: 'Qwen3-VL-Plus', info: { meta: { chat_type: ['t2t'] } } },
    { id: 'qwen3.8-max', name: 'duplicate should be ignored' },
    { name: 'missing-id' }
  ]

  const models = buildDetectedModelList(input)
  assert.deepEqual(models.map(model => model.id), ['qwen3.8-max', 'qwen3-vl-plus'])
  assert.deepEqual(models[0].info.meta.chat_type, ['t2t', 't2i'])
  assert.equal(models.some(model => /-(?:thinking|search|image|video|image-edit)$/.test(model.id)), false)
})

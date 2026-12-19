const test = require('node:test')
const assert = require('node:assert/strict')
const { Logger } = require('../src/utils/logger')

const makeLogger = (options = {}) => new Logger({
  level: 'DEBUG',
  enableFileLog: false,
  consoleOutput: false,
  maxMemoryEntries: 100,
  ...options
})

test('memory log keeps only the newest entries within capacity', () => {
  const logger = makeLogger()
  for (let i = 0; i < 105; i += 1) logger.info(`message ${i}`, 'TEST')
  const entries = logger.getEntries({ limit: 200 })
  assert.equal(entries.length, 100)
  assert.equal(entries[0].message, 'message 5')
  assert.equal(entries.at(-1).message, 'message 104')
})

test('memory log supports level module search and limit filters', () => {
  const logger = makeLogger()
  logger.info('server started', 'SERVER', '', { port: 3031 })
  logger.warn('account needs refresh', 'ACCOUNT')
  logger.error('model request failed', 'CHAT', '', { model: 'Qwen3.8-Max' })
  assert.equal(logger.getEntries({ level: 'ERROR' }).length, 1)
  assert.equal(logger.getEntries({ module: 'account' }).length, 1)
  assert.equal(logger.getEntries({ search: 'qwen3.8' }).length, 1)
  assert.equal(logger.getEntries({ limit: 2 }).length, 2)
  assert.deepEqual(logger.getModules(), ['ACCOUNT', 'CHAT', 'SERVER'])
})

test('memory log redacts secrets and handles circular values', () => {
  const logger = makeLogger()
  const circular = { password: 'secret-password', nested: { apiKey: 'sk-private' } }
  circular.self = circular
  logger.info('Authorization: Bearer abc123 cookie=session-token', 'AUTH', '', circular)
  const [entry] = logger.getEntries()
  assert.doesNotMatch(entry.message, /abc123|session-token/)
  assert.equal(entry.data.password, '***')
  assert.equal(entry.data.nested.apiKey, '***')
  assert.equal(entry.data.self, '[Circular]')
})

test('clearEntries returns the removed entry count', () => {
  const logger = makeLogger()
  logger.info('one', 'TEST')
  logger.error('two', 'TEST')
  assert.equal(logger.clearEntries(), 2)
  assert.equal(logger.getEntries().length, 0)
})

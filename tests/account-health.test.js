const test = require('node:test')
const assert = require('node:assert/strict')
const AccountRotator = require('../src/utils/account-rotator')

const makeRotator = () => {
  const rotator = new AccountRotator()
  rotator.setAccounts([
    { email: 'a@test.com', token: 'token-a' },
    { email: 'b@test.com', token: 'token-b' }
  ])
  return rotator
}

test('classifyErrorCode maps status codes and transport codes', () => {
  const { ERROR_TYPES, classifyErrorCode } = AccountRotator
  assert.equal(classifyErrorCode('UPSTREAM_SECURITY_CHALLENGE'), ERROR_TYPES.CAPTCHA)
  assert.equal(classifyErrorCode(401), ERROR_TYPES.TOKEN_INVALID)
  assert.equal(classifyErrorCode(403), ERROR_TYPES.CAPTCHA)
  assert.equal(classifyErrorCode(429), ERROR_TYPES.RATE_LIMIT)
  assert.equal(classifyErrorCode(500), ERROR_TYPES.HTTP)
  assert.equal(classifyErrorCode('ECONNRESET'), ERROR_TYPES.TRANSPORT)
  assert.equal(classifyErrorCode('ETIMEDOUT'), ERROR_TYPES.TRANSPORT)
  assert.equal(classifyErrorCode(undefined), ERROR_TYPES.HTTP)
})

test('recordSecurityChallenge marks account unavailable and exposes type', () => {
  const rotator = makeRotator()
  rotator.recordSecurityChallenge('a@test.com')

  const stats = rotator.getStats().usageStats['a@test.com']
  assert.equal(stats.available, false)
  assert.equal(stats.lastErrorType, 'captcha')
  assert.equal(stats.lastErrorCode, 'UPSTREAM_SECURITY_CHALLENGE')
  assert.equal(typeof stats.securityChallengeUntil, 'number')
  assert.equal(stats.errors, 1)

  // 另一个账号不受影响
  assert.equal(rotator.getStats().usageStats['b@test.com'].available, true)

  // 选取时跳过风控账号
  const selected = rotator.getNextAccount()
  assert.equal(selected.email, 'b@test.com')
})

test('security challenge cooldown expires automatically', () => {
  const rotator = makeRotator()
  rotator.securityChallengePeriod = 10 // 10ms，便于测试
  rotator.recordSecurityChallenge('a@test.com')
  assert.equal(rotator._isAccountAvailable({ email: 'a@test.com', token: 'token-a' }), false)

  return new Promise((resolve) => {
    setTimeout(() => {
      assert.equal(rotator._isAccountAvailable({ email: 'a@test.com', token: 'token-a' }), true)
      assert.equal(rotator.getStats().usageStats['a@test.com'].securityChallengeUntil, null)
      resolve()
    }, 20)
  })
})

test('resetFailures clears security challenge cooldown', () => {
  const rotator = makeRotator()
  rotator.recordSecurityChallenge('a@test.com')
  assert.equal(rotator._isAccountAvailable({ email: 'a@test.com', token: 'token-a' }), false)

  rotator.resetFailures('a@test.com')
  assert.equal(rotator._isAccountAvailable({ email: 'a@test.com', token: 'token-a' }), true)
})

test('recordSuccess clears error indicators and accumulates counters', () => {
  const rotator = makeRotator()
  rotator.recordError('a@test.com', 500)
  let stats = rotator.getStats().usageStats['a@test.com']
  assert.equal(stats.lastErrorCode, 500)
  assert.equal(stats.lastErrorType, 'http')

  rotator.recordSuccess('a@test.com')
  stats = rotator.getStats().usageStats['a@test.com']
  assert.equal(stats.lastErrorAt, null)
  assert.equal(stats.lastErrorCode, null)
  assert.equal(stats.lastErrorType, null)
  assert.equal(stats.successes, 1)
})

test('requestCount increments on selection', () => {
  const rotator = makeRotator()
  rotator.getNextAccount()
  rotator.getNextAccount()
  const totalRequests = Object.values(rotator.getStats().usageStats)
    .reduce((sum, stat) => sum + stat.requests, 0)
  assert.equal(totalRequests, 2)
})

test('recordFailure classifies transport code and counts toward cooldown', () => {
  const rotator = makeRotator()
  rotator.maxFailures = 2
  rotator.recordFailure('a@test.com', 'ECONNRESET')
  rotator.recordFailure('a@test.com', 'ECONNRESET')

  const stats = rotator.getStats().usageStats['a@test.com']
  assert.equal(stats.lastErrorType, 'transport')
  assert.equal(stats.errors, 2)
  assert.equal(stats.available, false)
  assert.equal(typeof stats.cooldownEndsAt, 'number')
})

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  SECURITY_CHALLENGE_MESSAGE,
  isSecurityChallengeUrl,
  isSecurityChallengePayload,
  assertUsableMediaUrl
} = require('../src/utils/security-challenge.js')

test('detects Qwen x5 captcha punish URLs', () => {
  const url = 'https://chat.qwen.ai:443//api/v2/chat/completions/_____tmd_____/punish?x5secdata=test&x5step=2&action=captcha&pureCaptcha='
  assert.equal(isSecurityChallengeUrl(url), true)
})

test('allows ordinary generated media URLs', () => {
  const url = 'https://cdn.example.com/generated/test-image.png?token=abc'
  assert.equal(isSecurityChallengeUrl(url), false)
  assert.equal(assertUsableMediaUrl(url), url)
})

test('security challenge becomes an explicit 502 upstream error', () => {
  const url = 'https://chat.qwen.ai/api/punish?action=captcha'
  assert.throws(
    () => assertUsableMediaUrl(url),
    error => error.status === 502 && error.code === 'UPSTREAM_SECURITY_CHALLENGE' && error.error === SECURITY_CHALLENGE_MESSAGE
  )
})


test('detects Qwen validation error payloads', () => {
  const payload = {
    ret: ['FAIL_SYS_USER_VALIDATE', 'RGV587_ERROR::SM::blocked'],
    data: {
      url: 'https://chat.qwen.ai/api/v2/chat/completions/_____tmd_____/punish?x5secdata=test&action=captcha'
    }
  }
  assert.equal(isSecurityChallengePayload(payload), true)
  assert.equal(isSecurityChallengePayload(JSON.stringify(payload)), true)
})

test('detects captcha URLs nested in an otherwise successful chat delta', () => {
  const payload = {
    choices: [{
      delta: {
        content: '![image](https://chat.qwen.ai/api/punish?x5secdata=test&action=captcha)'
      }
    }]
  }
  assert.equal(isSecurityChallengePayload(payload), true)
})

test('allows ordinary OpenAI-compatible chat chunks', () => {
  const payload = {
    choices: [{ delta: { content: 'hello' } }]
  }
  assert.equal(isSecurityChallengePayload(payload), false)
})

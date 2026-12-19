const SECURITY_CHALLENGE_CODE = 'UPSTREAM_SECURITY_CHALLENGE'
const SECURITY_CHALLENGE_MESSAGE = 'Qwen 上游触发了安全验证（CAPTCHA），当前账号或网络暂时无法调用模型。请先在 Qwen 官网完成验证并正常发送一次消息，再返回本项目刷新账号令牌后重试。'

/** Detect whether a URL is actually a Qwen/Alibaba security challenge page. */
const isSecurityChallengeUrl = (value) => {
  if (typeof value !== 'string' || value.trim() === '') return false

  const raw = value.trim().toLowerCase()
  if (raw.includes('action=captcha') || raw.includes('purecaptcha=') || raw.includes('x5secdata=')) {
    return true
  }

  try {
    const parsed = new URL(value)
    const path = parsed.pathname.toLowerCase()
    const action = (parsed.searchParams.get('action') || '').toLowerCase()
    return path.includes('/punish') || action === 'captcha'
  } catch (error) {
    return raw.includes('/punish') && raw.includes('captcha')
  }
}

/** Detect a Qwen WAF/security challenge in raw JSON, SSE JSON, or text. */
const isSecurityChallengePayload = (payload) => {
  if (payload === null || payload === undefined) return false

  if (typeof payload === 'string') {
    const raw = payload.trim()
    if (!raw) return false
    if (isSecurityChallengeUrl(raw)) return true

    try {
      return isSecurityChallengePayload(JSON.parse(raw))
    } catch (error) {
      const lower = raw.toLowerCase()
      const hasValidationCode = lower.includes('fail_sys_user_validate') || lower.includes('rgv587_error')
      const looksLikeErrorEnvelope = lower.includes('\"ret\"') || lower.includes('\"data\"') || lower.includes('\"url\"')
      const hasCaptchaUrl = lower.includes('/punish') && (lower.includes('captcha') || lower.includes('x5secdata'))
      return (hasValidationCode && looksLikeErrorEnvelope) || hasCaptchaUrl
    }
  }

  if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
    return isSecurityChallengePayload(Buffer.from(payload).toString('utf8'))
  }

  if (typeof payload !== 'object') return false

  if (isSecurityChallengeUrl(payload?.data?.url) || isSecurityChallengeUrl(payload?.url)) {
    return true
  }

  const ret = Array.isArray(payload.ret) ? payload.ret : []
  if (ret.some(item => {
    const text = String(item || '').toLowerCase()
    return text.includes('fail_sys_user_validate') || text.includes('rgv587_error')
  })) {
    return true
  }

  const codeText = String(payload.code || payload.error_code || payload.errorCode || '').toLowerCase()
  if (codeText.includes('fail_sys_user_validate') || codeText.includes('rgv587_error')) {
    return true
  }

  try {
    const serialized = JSON.stringify(payload).toLowerCase()
    return serialized.includes('/punish') && (
      serialized.includes('action=captcha') ||
      serialized.includes('purecaptcha') ||
      serialized.includes('x5secdata')
    )
  } catch (error) {
    return false
  }
}

const createSecurityChallengeError = () => ({
  status: 502,
  code: SECURITY_CHALLENGE_CODE,
  error: SECURITY_CHALLENGE_MESSAGE
})

/** Reject a security challenge URL instead of treating it as generated media. */
const assertUsableMediaUrl = (value) => {
  if (isSecurityChallengeUrl(value)) {
    throw createSecurityChallengeError()
  }
  return value
}

module.exports = {
  SECURITY_CHALLENGE_CODE,
  SECURITY_CHALLENGE_MESSAGE,
  isSecurityChallengeUrl,
  isSecurityChallengePayload,
  createSecurityChallengeError,
  assertUsableMediaUrl
}

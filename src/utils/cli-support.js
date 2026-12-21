const DEFAULT_CLI_QUOTA_LIMIT = 2000

function getAccountCliState(account, rotatorRecord = {}, now = Date.now()) {
  const WARN_WINDOW_MS = 15 * 60 * 1000
  const TOKEN_EXPIRING_MS = 6 * 60 * 60 * 1000

  const cooldownEndsAt = rotatorRecord.cooldownEndsAt || null
  const lastErrorAt = rotatorRecord.lastErrorAt || null
  const lastErrorCode = rotatorRecord.lastErrorCode || null
  const lastErrorType = rotatorRecord.lastErrorType || null
  const securityChallengeUntil = rotatorRecord.securityChallengeUntil || null
  const cliUnavailableReason = account.cli_unavailable_reason || null

  let kind = 'active'
  // 凭据本身已失效（JWT 过期）——最高优先级：账号在重新认证前完全不可用，
  // 该状态必须盖过 CLI/风控/冷却等次级状态，让面板一眼看出"这个账号要重新绑定"
  const tokenExpired = Boolean(account.expires) && (Number(account.expires) * 1000) <= now
  if (account.enabled === false) {
    // 用户手动停用：优先于一切运行态状态，面板显示"已停用"
    kind = 'disabled'
  } else if (tokenExpired) {
    kind = 'token_invalid'
  } else if (cliUnavailableReason === 'unsupported') {
    kind = 'cli_unsupported'
  } else if (cliUnavailableReason === 'disabled') {
    kind = 'cli_disabled'
  } else if (!account.cli_info && !cliUnavailableReason) {
    kind = 'cli_pending'
  } else if (securityChallengeUntil && now < securityChallengeUntil) {
    // 上游风控验证（CAPTCHA）中——优先于普通 cooldown 展示
    kind = 'captcha'
  } else if (cooldownEndsAt && now < cooldownEndsAt) {
    kind = 'cooldown'
  } else if (lastErrorAt && (now - lastErrorAt) < WARN_WINDOW_MS) {
    kind = 'warn'
  } else if (account.expires && (account.expires * 1000 - now) < TOKEN_EXPIRING_MS) {
    kind = 'token_expiring'
  }

  return {
    enabled: account.enabled !== false,
    stats: account.stats || { chat: { input: 0, output: 0 }, cli: { calls: 0, input: 0, output: 0 } },
    cliRequestNumber: account.cli_info?.request_number || 0,
    cliQuotaLimit: kind === 'cli_unsupported' ? 0 : DEFAULT_CLI_QUOTA_LIMIT,
    status: {
      kind,
      cooldownEndsAt,
      lastErrorAt,
      lastErrorCode,
      lastErrorType,
      securityChallengeUntil,
      cliUnavailableReason
    },
    health: {
      requests: rotatorRecord.requests || 0,
      successes: rotatorRecord.successes || 0,
      errors: rotatorRecord.errors || 0,
      lastTokenRefresh: account.lastTokenRefresh || null
    }
  }
}

module.exports = {
  DEFAULT_CLI_QUOTA_LIMIT,
  getAccountCliState
}

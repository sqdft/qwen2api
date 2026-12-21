const express = require('express')
const router = express.Router()
const config = require('../config')
const accountManager = require('../utils/account')

/**
 * 无鉴权探活端点（只返回聚合状态，不包含任何凭据）。
 * 供 Docker healthcheck / 外部监控 / 面板诊断使用。
 */
router.get('/health', async (req, res) => {
  const startedAt = Date.now()
  const channels = {}

  // Qwen：账号总数 + 轮询器可用数
  try {
    const rotation = accountManager.accountRotator.getStats()
    channels.qwen = {
      total: rotation.total,
      available: rotation.available,
      inCooldown: rotation.inCooldown
    }
  } catch (error) {
    channels.qwen = { error: error.message }
  }

  // Kimi / MiniMax：账号池健康
  try {
    const pool = require('../providers/kimi/pool.js')
    await pool.ready()
    const health = pool.getHealthStats()
    channels.kimi = { total: health.total, available: health.available, disabled: health.disabled }
  } catch (error) {
    channels.kimi = { error: error.message }
  }
  try {
    const pool = require('../providers/minimax/pool.js')
    await pool.ready()
    const health = pool.getHealthStats()
    channels.minimax = { total: health.total, available: health.available, disabled: health.disabled }
  } catch (error) {
    channels.minimax = { error: error.message }
  }

  // z.ai：账号池 + WAF 熔断状态
  try {
    const pool = require('../providers/zai/pool.js')
    await pool.ready()
    const health = pool.getHealthStats()
    const { wafBreaker } = require('../providers/zai/client.js')
    channels.zai = {
      total: health.total,
      available: health.available,
      inCooldown: health.inCooldown,
      wafBlocked: wafBreaker.isBlocked()
    }
  } catch (error) {
    channels.zai = { error: error.message }
  }

  // miora：单登录态
  try {
    const { describeState } = require('../providers/miora/auth-state.js')
    const state = describeState()
    channels.miora = { available: Boolean(state.exists && state.has_token), hasToken: Boolean(state.has_token) }
  } catch (error) {
    channels.miora = { error: error.message }
  }

  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    version: require('../../package.json').version,
    dataSaveMode: config.dataSaveMode,
    logLevel: config.logLevel,
    elapsedMs: Date.now() - startedAt,
    channels
  })
})

// 兼容 /healthz
router.get('/healthz', (req, res) => res.redirect(307, '/health'))

module.exports = router

const express = require('express')
const router = express.Router()
const fs = require('fs')
const path = require('path')
const config = require('../config')
const { adminKeyVerify } = require('../middlewares/authorization')
const { logger } = require('../utils/logger')

/**
 * 一键体检：聚合环境、浏览器、各通道账号池、日志与持久化状态。
 * 只读聚合，动作由前端按 check.action 调已有接口完成。
 */
const check = (id, label, status, detail, action = null) => ({ id, label, status, detail, action })

router.get('/diagnostics', adminKeyVerify, async (req, res) => {
  const checks = []

  // 1. 基础配置
  checks.push(check(
    'env.apiKey',
    'API_KEY 已配置',
    config.adminKey ? 'ok' : 'error',
    config.adminKey ? `管理员密钥长度 ${String(config.adminKey).length}` : '未配置 API_KEY，服务无法鉴权'
  ))
  checks.push(check(
    'env.listen',
    '监听地址',
    'ok',
    `${config.listenAddress || '0.0.0.0'}:${config.listenPort}`
  ))
  checks.push(check(
    'env.persistence',
    '运行时设置持久化',
    config.dataSaveMode === 'none' ? 'warn' : 'ok',
    config.dataSaveMode === 'none'
      ? 'DATA_SAVE_MODE=none：面板设置只保存在内存，重启会恢复默认值'
      : `DATA_SAVE_MODE=${config.dataSaveMode}`,
    config.dataSaveMode === 'none' ? { type: 'link', to: '/settings', label: '查看设置说明' } : null
  ))

  // 2. 目录与浏览器
  try {
    const dataDir = path.join(__dirname, '../../data')
    fs.accessSync(dataDir, fs.constants.W_OK)
    checks.push(check('fs.data', 'data/ 目录可写', 'ok', dataDir))
  } catch (error) {
    checks.push(check('fs.data', 'data/ 目录可写', 'error', error.message))
  }
  try {
    const logDir = path.resolve(config.logDir || './logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.accessSync(logDir, fs.constants.W_OK)
    checks.push(check('fs.logs', 'logs/ 目录可写', 'ok', `${logDir}（文件日志：${config.enableFileLog ? '开启' : '关闭'}）`))
  } catch (error) {
    checks.push(check('fs.logs', 'logs/ 目录可写', 'warn', error.message))
  }
  try {
    const { detectBrowserPath } = require('../providers/qwen/auth.js')
    const browser = detectBrowserPath()
    checks.push(check(
      'browser',
      'Chrome / Edge 可用',
      browser ? 'ok' : 'error',
      browser || '未找到 Chrome/Edge：绑定窗口与 miora 页面驱动不可用'
    ))
  } catch (error) {
    checks.push(check('browser', 'Chrome / Edge 可用', 'warn', error.message))
  }

  // 3. 各通道账号池
  try {
    const rotation = require('../utils/account').accountRotator.getStats()
    const status = rotation.total === 0 ? 'warn' : (rotation.available === 0 ? 'error' : 'ok')
    checks.push(check(
      'channel.qwen',
      'Qwen 通道',
      status,
      `账号 ${rotation.total} 个，可用 ${rotation.available} 个，冷却 ${rotation.inCooldown} 个`,
      rotation.total === 0 ? { type: 'link', to: '/', label: '去添加账号' } : null
    ))
  } catch (error) {
    checks.push(check('channel.qwen', 'Qwen 通道', 'error', error.message))
  }

  for (const [channel, modulePath] of [
    ['kimi', '../providers/kimi/pool.js'],
    ['minimax', '../providers/minimax/pool.js'],
    ['zai', '../providers/zai/pool.js']
  ]) {
    try {
      const pool = require(modulePath)
      await pool.ready()
      const health = pool.getHealthStats()
      const status = health.total === 0 ? 'warn' : (health.available === 0 ? 'error' : 'ok')
      let action = health.total === 0 ? { type: 'link', to: '/', label: '去添加账号' } : null
      let detail = `账号 ${health.total} 个，可用 ${health.available} 个`
      if (channel === 'zai') {
        const { wafBreaker } = require('../providers/zai/client.js')
        if (wafBreaker.isBlocked()) {
          detail += '；WAF 熔断中'
          action = { type: 'api', method: 'post', url: '/api/zai/clearWafBlock', label: '清除 WAF 熔断' }
        }
      }
      checks.push(check(`channel.${channel}`, `${channel === 'zai' ? 'z.ai' : channel} 通道`, status, detail, action))
    } catch (error) {
      checks.push(check(`channel.${channel}`, `${channel} 通道`, 'error', error.message))
    }
  }

  try {
    const { describeState } = require('../providers/miora/auth-state.js')
    const state = describeState()
    checks.push(check(
      'channel.miora',
      'miora 通道',
      state.exists && state.has_token ? 'ok' : 'warn',
      state.exists ? `登录态已保存（${state.saved_at || '时间未知'}）` : '尚未绑定 miora 登录态',
      state.exists && state.has_token ? null : { type: 'link', to: '/', label: '去绑定账号' }
    ))
  } catch (error) {
    checks.push(check('channel.miora', 'miora 通道', 'error', error.message))
  }

  // 4. 最近日志
  try {
    const since = Date.now() - 24 * 60 * 60 * 1000
    const recent = logger.getEntries({ limit: logger.options.maxMemoryEntries })
      .filter(entry => entry.time >= since)
    const errors = recent.filter(entry => entry.level === 'ERROR').length
    const warns = recent.filter(entry => entry.level === 'WARN').length
    checks.push(check(
      'logs.recent',
      '最近 24 小时日志',
      errors > 0 ? 'error' : (warns > 0 ? 'warn' : 'ok'),
      `ERROR ${errors} 条，WARN ${warns} 条（内存日志最多 ${logger.options.maxMemoryEntries} 条）`,
      { type: 'link', to: '/logs', label: '查看日志' }
    ))
  } catch (error) {
    checks.push(check('logs.recent', '最近 24 小时日志', 'warn', error.message))
  }

  const summary = checks.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] || 0) + 1
    return acc
  }, { ok: 0, warn: 0, error: 0 })

  res.json({
    generatedAt: new Date().toISOString(),
    summary,
    checks
  })
})

module.exports = router

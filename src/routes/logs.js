const express = require('express')
const router = express.Router()
const { adminKeyVerify } = require('../middlewares/authorization')
const { logger } = require('../utils/logger')

const normalizeFilters = (query = {}) => ({
  level: String(query.level || '').trim(),
  module: String(query.module || '').trim(),
  search: String(query.search || '').trim(),
  requestId: String(query.requestId || '').trim()
})

const normalizeLimit = (value, fallback = 300) => {
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(logger.options.maxMemoryEntries, Math.max(1, parsed))
}

router.get('/logs', adminKeyVerify, (req, res) => {
  const filters = normalizeFilters(req.query)
  const limit = normalizeLimit(req.query.limit)
  const matchingEntries = logger.getEntries({
    ...filters,
    limit: logger.options.maxMemoryEntries
  })
  const entries = matchingEntries.slice(-limit).reverse()
  const summary = matchingEntries.reduce((counts, entry) => {
    counts[entry.level] = (counts[entry.level] || 0) + 1
    return counts
  }, { DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 })

  res.json({
    entries,
    total: matchingEntries.length,
    modules: logger.getModules(),
    summary,
    capacity: logger.options.maxMemoryEntries
  })
})

router.delete('/logs', adminKeyVerify, (req, res) => {
  const cleared = logger.clearEntries()
  res.json({ cleared, message: `\u5df2\u6e05\u7a7a ${cleared} \u6761\u8fd0\u884c\u65e5\u5fd7` })
})

router.get('/logs/download', adminKeyVerify, (req, res) => {
  const filters = normalizeFilters(req.query)
  const limit = normalizeLimit(req.query.limit, logger.options.maxMemoryEntries)
  const entries = logger.getEntries({ ...filters, limit })
  const content = entries.length > 0
    ? `${entries.map(entry => logger.formatEntryText(entry)).join('\n\n')}\n`
    : '\u6682\u65e0\u7b26\u5408\u6761\u4ef6\u7684\u8fd0\u884c\u65e5\u5fd7\n'
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')

  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="qwen2api-logs-${timestamp}.log"`)
  res.send(`\uFEFF${content}`)
})

module.exports = router

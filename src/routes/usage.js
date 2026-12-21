const express = require('express')
const router = express.Router()
const { adminKeyVerify } = require('../middlewares/authorization')
const usageLedger = require('../utils/usage-ledger')
const { logger } = require('../utils/logger')

const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/
const GROUPS = new Set(['key', 'model', 'channel'])

/**
 * GET /api/stats/breakdown?from=YYYY-MM-DD&to=YYYY-MM-DD&groupBy=key|model|channel
 * 按 API Key / 模型 / 通道聚合用量台账（P2 用量看板 2.0）。
 */
router.get('/stats/breakdown', adminKeyVerify, async (req, res) => {
  try {
    const groupBy = String(req.query.groupBy || 'channel').toLowerCase()
    if (!GROUPS.has(groupBy)) {
      return res.status(400).json({ error: 'groupBy 必须是 key / model / channel' })
    }
    const from = String(req.query.from || '').trim()
    const to = String(req.query.to || '').trim()
    if ((from && !DATE_KEY_REGEX.test(from)) || (to && !DATE_KEY_REGEX.test(to))) {
      return res.status(400).json({ error: 'from/to 必须是 YYYY-MM-DD' })
    }
    const result = usageLedger.getBreakdown({ from: from || undefined, to: to || undefined, groupBy })
    res.json({ from: from || null, to: to || null, ...result })
  } catch (error) {
    logger.error('读取用量台账失败', 'USAGE', '', error)
    res.status(500).json({ error: error.message })
  }
})

module.exports = router

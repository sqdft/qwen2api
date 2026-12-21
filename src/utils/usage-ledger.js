const fs = require('fs')
const path = require('path')
const { logger } = require('./logger')
const { getApiKeyId } = require('./request-context')
const { writeJsonAtomicSync } = require('./json-store.js')

/**
 * 用量台账：按「日期 × API Key × 模型 × 通道」记录 token 用量。
 * 与账号维度的 statsHistory 并存：statsHistory 回答「哪个账号用了多少」，
 * 台账回答「哪个 Key / 模型 / 通道用了多少」，供 P2 用量看板使用。
 */

const LEDGER_FILE = path.join(__dirname, '../../data/usage-ledger.json')
const RETENTION_DAYS = 90

const dailyKey = (offsetDays = 0) => {
  const d = new Date(); d.setDate(d.getDate() + offsetDays)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const emptyBucket = () => ({ input: 0, output: 0, calls: 0 })

let state = null
let persistTimer = null

const load = () => {
  if (state) return state
  try {
    const raw = fs.readFileSync(LEDGER_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    state = { days: parsed && typeof parsed.days === 'object' ? parsed.days : {} }
  } catch (_) {
    state = { days: {} }
  }
  return state
}

const persist = () => {
  try {
    const data = load()
    const cutoff = dailyKey(-RETENTION_DAYS)
    for (const key of Object.keys(data.days)) {
      if (key < cutoff) delete data.days[key]
    }
    writeJsonAtomicSync(LEDGER_FILE, data, { mode: 0o600 })
  } catch (error) {
    logger.error(`用量台账持久化失败: ${error.message}`, 'USAGE')
  }
}

const schedulePersist = () => {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(persist, 3000)
}

/** 由模型名推断通道（延迟 require，避免与 provider 模块形成初始化环） */
const channelOfModel = model => {
  const id = String(model || '').trim()
  try {
    if (require('../providers/zai/models.js').isZaiModel(id)) return 'zai'
    if (require('../providers/kimi/controller.js').isKimiModel(id)) return 'kimi'
    if (require('../providers/minimax/controller.js').isMinimaxModel(id)) return 'minimax'
    if (require('../providers/miora/models.js').isMioraModel(id)) return 'miora'
  } catch (_) { /* 初始化期忽略 */ }
  return 'qwen'
}

const bump = (bucketMap, key, input, output, calls) => {
  const bucket = bucketMap[key] = bucketMap[key] || emptyBucket()
  bucket.input += input
  bucket.output += output
  bucket.calls += calls
}

/**
 * 记录一次请求的用量。
 * @param {{model?:string, channel?:string, input?:number, output?:number, calls?:number, keyId?:string}} entry
 */
const record = (entry = {}) => {
  try {
    const input = Number(entry.input) || 0
    const output = Number(entry.output) || 0
    const calls = Number(entry.calls) || 0
    if (!input && !output && !calls) return
    const model = String(entry.model || '').trim() || 'unknown'
    const channel = String(entry.channel || '').trim() || channelOfModel(model)
    const keyId = String(entry.keyId || getApiKeyId() || 'unknown').trim()

    const data = load()
    const day = dailyKey()
    const dayBucket = data.days[day] = data.days[day] || {
      totals: emptyBucket(),
      byKey: {},
      byModel: {},
      byChannel: {}
    }
    dayBucket.totals = dayBucket.totals || emptyBucket()
    dayBucket.byKey = dayBucket.byKey || {}
    dayBucket.byModel = dayBucket.byModel || {}
    dayBucket.byChannel = dayBucket.byChannel || {}

    dayBucket.totals.input += input
    dayBucket.totals.output += output
    dayBucket.totals.calls += calls
    bump(dayBucket.byKey, keyId, input, output, calls)
    bump(dayBucket.byModel, model, input, output, calls)
    bump(dayBucket.byChannel, channel, input, output, calls)
    schedulePersist()
  } catch (error) {
    logger.warn(`用量台账记录失败: ${error.message}`, 'USAGE')
  }
}

const inRange = (from, to) => {
  const data = load()
  return Object.entries(data.days)
    .filter(([day]) => (!from || day >= from) && (!to || day <= to))
    .map(([, value]) => value)
}

/**
 * 按维度聚合。
 * @param {{from?:string,to?:string,groupBy?:'key'|'model'|'channel'}} options
 */
const getBreakdown = ({ from, to, groupBy = 'channel' } = {}) => {
  const field = groupBy === 'key' ? 'byKey' : groupBy === 'model' ? 'byModel' : 'byChannel'
  const map = new Map()
  for (const day of inRange(from, to)) {
    for (const [key, value] of Object.entries(day[field] || {})) {
      const bucket = map.get(key) || emptyBucket()
      bucket.input += Number(value.input) || 0
      bucket.output += Number(value.output) || 0
      bucket.calls += Number(value.calls) || 0
      map.set(key, bucket)
    }
  }
  const rows = [...map.entries()].map(([key, value]) => ({
    key,
    input: value.input,
    output: value.output,
    calls: value.calls,
    totalTokens: value.input + value.output
  }))
  const grandTotal = rows.reduce((sum, row) => sum + row.totalTokens, 0)
  return {
    groupBy,
    totals: rows.reduce((acc, row) => ({
      input: acc.input + row.input,
      output: acc.output + row.output,
      calls: acc.calls + row.calls,
      totalTokens: acc.totalTokens + row.totalTokens
    }), { input: 0, output: 0, calls: 0, totalTokens: 0 }),
    rows: rows
      .map(row => ({ ...row, share: grandTotal > 0 ? Math.round(row.totalTokens / grandTotal * 1000) / 10 : 0 }))
      .sort((a, b) => b.totalTokens - a.totalTokens)
  }
}

module.exports = { record, getBreakdown, channelOfModel, LEDGER_FILE }

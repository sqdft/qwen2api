const fs = require('fs')
const path = require('path')
const { logger } = require('../../utils/logger')
const { writeJsonAtomicSync } = require('../../utils/json-store.js')

/**
 * miora 用量统计。
 * miora 只有一份登录态（没有账号池），因此用单独一个轻量统计文件记录每日 token 估算，
 * 并以伪账号 `miora:<model>` 并入 /api/statsHistory，供统计页统一展示。
 */

const MIORA_STATS_FILE = path.join(__dirname, '../../../data/miora-stats.json')
const HISTORY_RETENTION_DAYS = 90

const dailyKey = (offsetDays = 0) => {
    const d = new Date(); d.setDate(d.getDate() + offsetDays)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const pruneStatsHistory = history => {
    const cutoff = dailyKey(-HISTORY_RETENTION_DAYS)
    for (const key of Object.keys(history)) { if (key < cutoff) delete history[key] }
    return history
}

let state = null
let persistTimer = null

const load = () => {
    if (state) return state
    try {
        const raw = fs.readFileSync(MIORA_STATS_FILE, 'utf8')
        const parsed = JSON.parse(raw)
        state = {
            byModel: parsed && typeof parsed.byModel === 'object' ? parsed.byModel : {}
        }
    } catch (_) {
        state = { byModel: {} }
    }
    return state
}

const persist = () => {
    try {
        writeJsonAtomicSync(MIORA_STATS_FILE, load(), { mode: 0o600 })
    } catch (error) {
        logger.error(`miora 用量统计持久化失败: ${error.message}`, 'MIORA')
    }
}

/**
 * 记录一次 miora 补全的 token 估算
 * @param {string} model - 模型名（裸名或带 miora: 前缀均可）
 * @param {{ input?: number, output?: number }} usage
 */
const accumulateStats = (model, usage = {}) => {
    const data = load()
    const key = String(model || 'auto').trim() || 'auto'
    const entry = data.byModel[key] = data.byModel[key] || { statsHistory: {} }
    entry.statsHistory = entry.statsHistory || {}
    const day = dailyKey()
    const bucket = entry.statsHistory[day] = entry.statsHistory[day] || { chat: { input: 0, output: 0 } }
    bucket.chat = bucket.chat || { input: 0, output: 0 }
    bucket.chat.input += Number(usage.input) || 0
    bucket.chat.output += Number(usage.output) || 0
    pruneStatsHistory(entry.statsHistory)
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(persist, 3000)
}

/** 统计页伪账号视图：miora:<model> */
const getDailyHistoryAccounts = () => {
    const data = load()
    return Object.entries(data.byModel || {}).map(([model, entry]) => {
        const history = {}
        const src = entry.statsHistory || {}
        for (const key of Object.keys(src)) {
            const chat = src[key]?.chat || {}
            history[key] = { chat: { input: Number(chat.input) || 0, output: Number(chat.output) || 0 } }
        }
        return { email: `miora:${model}`, history }
    })
}

module.exports = { MIORA_STATS_FILE, accumulateStats, getDailyHistoryAccounts }

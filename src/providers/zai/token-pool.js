const fs = require('fs')
const path = require('path')
const { logger } = require('../../utils/logger')

/**
 * 设备 token 池（生成 captcha_verify_param 的消耗品）
 * 来源：token-collector 采集自 chat.z.ai 页面的 window.z_um.getToken()。
 * 存储：data/zai-device-tokens.json
 */

const TOKEN_FILE = path.join(__dirname, '../../../data/zai-device-tokens.json')

const read = () => {
    try {
        const data = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'))
        return Array.isArray(data.tokens) ? data.tokens : []
    } catch (_) {
        return []
    }
}

const write = (tokens) => {
    try {
        fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true })
        fs.writeFileSync(TOKEN_FILE, JSON.stringify({ tokens }, null, 2))
    } catch (error) {
        logger.error(`设备 token 池写入失败: ${error.message}`, 'ZAI')
    }
}

const count = () => read().length

/** 取出一个 token（FIFO），无剩余返回 null */
const pop = () => {
    const tokens = read()
    const token = tokens.shift() || null
    if (token) write(tokens)
    return token
}

/** 批量入池（去重） */
const add = (newTokens) => {
    const existing = read()
    const known = new Set(existing)
    let added = 0
    for (const t of newTokens || []) {
        const v = String(t || '').trim()
        if (v && !known.has(v)) {
            existing.push(v)
            known.add(v)
            added++
        }
    }
    if (added > 0) write(existing)
    return added
}

module.exports = { count, pop, add }

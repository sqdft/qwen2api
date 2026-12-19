const fs = require('fs')
const path = require('path')
const { logger } = require('../../utils/logger')

/**
 * z.ai 绑定专用日志
 *
 * 主 logger 的文件输出受 ENABLE_FILE_LOG 开关控制（当前 .env 为 false），
 * 绑定过程中的错误只会打到控制台/内存环形缓冲，重启后即丢失。
 * 本模块把绑定全生命周期事件强制落盘到 logs/zai-binding.log，
 * 便于事后排查"绑定为什么没成功"这类问题。
 *
 * 约定：绝不写入 JWT/token 明文，只记录事件、状态与错误消息。
 */

const BINDING_LOG_FILE = path.join(__dirname, '../../../logs/zai-binding.log')
const BINDING_LOG_MAX_BYTES = 5 * 1024 * 1024

const writeLine = (line) => {
    try {
        fs.mkdirSync(path.dirname(BINDING_LOG_FILE), { recursive: true })
        try {
            const stat = fs.statSync(BINDING_LOG_FILE)
            if (stat.size > BINDING_LOG_MAX_BYTES) {
                fs.renameSync(BINDING_LOG_FILE, BINDING_LOG_FILE.replace(/\.log$/, `_${Date.now()}.log`))
            }
        } catch (_) { /* 文件不存在则无需轮转 */ }
        fs.appendFileSync(BINDING_LOG_FILE, line + '\n', 'utf-8')
    } catch (_) { /* 日志失败绝不影响绑定流程 */ }
}

/**
 * 记录一条绑定日志
 * @param {'INFO'|'WARN'|'ERROR'|'SUCCESS'} level - 级别
 * @param {string} message - 消息
 * @param {any} [data] - 附加数据（对象/字符串；Error 会带上 stack）
 */
const bindingLog = (level, message, data = null) => {
    const timestamp = new Date().toISOString()
    let detail = ''
    if (data !== null && data !== undefined) {
        if (data instanceof Error) {
            detail = `${data.message}\n${data.stack || ''}`
        } else if (typeof data === 'string') {
            detail = data
        } else {
            try { detail = JSON.stringify(data) } catch (_) { detail = String(data) }
        }
    }
    writeLine(`${timestamp} [${level}] ${message}${detail ? ` | ${detail}` : ''}`)

    // 同步镜像到主 logger：错误/告警/成功进控制台与内存日志，其余仅落盘
    if (level === 'ERROR') logger.error(message, 'ZAI-BIND', '', data instanceof Error ? { message: data.message } : data)
    else if (level === 'WARN') logger.warn(message, 'ZAI-BIND')
    else if (level === 'SUCCESS') logger.success(message, 'ZAI-BIND')
}

module.exports = { bindingLog, BINDING_LOG_FILE }

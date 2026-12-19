const fs = require('fs')
const path = require('path')

/**
 * 原子写 JSON 文件：先写同目录临时文件，再 rename 覆盖。
 *
 * 为什么需要：直接 writeFile/writeFileSync 覆盖目标文件时，一旦进程在写入
 * 过程中被强杀或磁盘写满，目标文件会被截断成非法 JSON。而账号池的加载逻辑
 * 遇到非法 JSON 会拿空池继续跑，进而把坏文件覆盖成空账号表（见各 pool 的
 * loadFailure 保护）。原子写从源头避免"半个文件"。
 *
 * 同目录 rename 在 POSIX 与 Windows 上都是原子替换，不会出现中间态。
 * 这里刻意保留同步实现：调用点（pool._persist）本身是同步的，
 * 改成异步会引入"进程退出时最后一次写入丢失"的新问题。
 */
const writeJsonAtomicSync = (file, data, { mode } = {}) => {
    const dir = path.dirname(file)
    fs.mkdirSync(dir, { recursive: true })
    const temporary = `${file}.${process.pid}.tmp`
    const payload = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
    try {
        fs.writeFileSync(temporary, payload, mode ? { mode } : undefined)
        fs.renameSync(temporary, file)
        if (mode) {
            try { fs.chmodSync(file, mode) } catch (_) { /* Windows 上 chmod 基本无效，忽略 */ }
        }
    } catch (error) {
        // 清理残留临时文件，避免下次误读
        try { fs.unlinkSync(temporary) } catch (_) { /* 不存在则忽略 */ }
        throw error
    }
}

module.exports = { writeJsonAtomicSync }

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

/**
 * 同步等待若干毫秒。
 * Windows 上另一进程短暂打开目标文件时 rename 可能返回 EPERM/EBUSY，
 * 重试之间需要让出时间片；此处不能用 setTimeout（同步路径无法 await）。
 */
const sleepSync = (ms) => {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
    } catch (_) { /* 极端环境不支持时退化为不等待 */ }
}

// Windows rename 覆盖被占用文件时会短暂失败，重试几次通常即可成功
const RENAME_RETRY_DELAYS = [15, 30, 60, 120]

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
    // 临时文件名带上 pid + 随机串：多个进程/多次写入共用同一目录时，
    // 只用 pid 仍可能在同一进程的并发路径里撞名（例如重入的异步任务）。
    const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    const payload = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
    try {
        fs.writeFileSync(temporary, payload, mode ? { mode } : undefined)
        for (let attempt = 0; ; attempt += 1) {
            try {
                fs.renameSync(temporary, file)
                break
            } catch (error) {
                const retryable = ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)
                if (!retryable || attempt >= RENAME_RETRY_DELAYS.length) throw error
                sleepSync(RENAME_RETRY_DELAYS[attempt])
            }
        }
        if (mode) {
            try { fs.chmodSync(file, mode) } catch (_) { /* Windows 上 chmod 基本无效，忽略 */ }
        }
    } catch (error) {
        // 清理残留临时文件，避免下次误读
        try { fs.unlinkSync(temporary) } catch (_) { /* 不存在则忽略 */ }
        throw error
    }
}

const LOCK_SUFFIX = '.lock'
const DEFAULT_LOCK_TIMEOUT_MS = 15000
const DEFAULT_STALE_MS = 45000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const lockPathFor = file => `${file}${LOCK_SUFFIX}`

/**
 * 同一进程内的等待队列（按锁路径）。
 * 跨进程靠锁文件；进程内如果两个异步任务同时写同一文件，若不排队，
 * 后一个会把前一个正常持有的锁误判为「自己的锁」或长时间空等。
 */
const processQueues = new Map()

const runInProcessQueue = (key, task) => {
    const previous = processQueues.get(key) || Promise.resolve()
    const run = previous.then(task, task)
    // 记录一个已消化错误的尾巴，队列清理不会把失败传递给后续任务
    const tail = run.then(() => {}, () => {})
    processQueues.set(key, tail)
    tail.then(() => {
        if (processQueues.get(key) === tail) processQueues.delete(key)
    })
    return run
}

/**
 * 读取锁文件；不存在或内容损坏都返回 null。
 * 锁文件由本模块创建，内容损坏通常意味着写入时进程被强杀。
 */
const readLock = lockPath => {
    try {
        const raw = fs.readFileSync(lockPath, 'utf8')
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : null
    } catch (_) {
        return null
    }
}

/**
 * 判断持锁进程是否仍存活。
 * - 同机进程：PID 存在且进程在跑；
 * - 跨主机共享目录：PID 无意义，只能依赖过期时间。
 * 拿不到 hostname 时按不存活处理，让过期逻辑接管。
 */
const isOwnerAlive = lock => {
    if (!lock || !Number(lock.pid)) return false
    // 本进程的锁不会出现在等待路径（进程内已排队），出现只可能是上一轮异常残留
    if (Number(lock.pid) === Number(process.pid)) return false
    if (lock.hostname !== require('os').hostname()) return true
    try {
        process.kill(Number(lock.pid), 0)
        return true
    } catch (error) {
        return error.code === 'EPERM'
    }
}

const removeLock = lockPath => {
    try {
        fs.unlinkSync(lockPath)
        return true
    } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
    }
}

/**
 * 独占创建锁文件。writeFileSync 的 wx 标志在 POSIX/Windows 都是原子的：
 * 已存在就抛 EEXIST，因此多个进程同时抢锁时只会有一个成功。
 * token 用于释放时确认「这个锁确实是本次事务创建的」。
 */
const tryCreateLock = (lockPath, token) => {
    const payload = JSON.stringify({
        pid: process.pid,
        hostname: require('os').hostname(),
        token,
        createdAt: Date.now()
    })
    try {
        fs.writeFileSync(lockPath, payload, { flag: 'wx' })
        return true
    } catch (error) {
        if (error.code === 'EEXIST') return false
        throw error
    }
}

/**
 * 以跨进程互斥的方式对 JSON 文件做一次「读—改—写」事务。
 *
 * 用途：主数据文件（data/data.json）由多个 PM2 worker 共用，各自
 * 「读整份 → 改自己的部分 → 写整份」会互相覆盖。这里用同目录锁文件
 * 把整段事务串行化，并在写回时复用原子写，避免半个文件。
 *
 * 注意：锁只保证同一台机器上的进程互斥；跨机器共享目录请用 Redis 模式。
 *
 * @param {string} file 目标 JSON 文件
 * @param {(data: Object) => Object|Promise<Object>} mutator 接收当前数据，返回要写回的数据
 * @param {Object} [options]
 * @param {number} [options.timeoutMs] 等锁上限，超时抛错
 * @param {number} [options.staleMs] 锁超过该时长且持有进程已不在时视为残留
 * @param {number} [options.mode] 文件权限
 * @returns {Promise<Object>} 写回的数据
 */
const updateJsonAtomic = (file, mutator, options = {}) => {
    if (typeof mutator !== 'function') throw new TypeError('updateJsonAtomic 需要 mutator 函数')

    const lockPath = lockPathFor(file)
    return runInProcessQueue(lockPath, async () => {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_LOCK_TIMEOUT_MS
        const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : DEFAULT_STALE_MS
        const deadline = Date.now() + timeoutMs
        const token = crypto.randomBytes(12).toString('hex')

        let waited = 0
        let acquired = false
        while (!acquired) {
            if (tryCreateLock(lockPath, token)) {
                acquired = true
                break
            }

            const owner = readLock(lockPath)
            const age = owner ? Date.now() - Number(owner.createdAt || 0) : Infinity
            // 只有「持有者已死」且「明显过期」才回收，避免把正常持锁者的锁抢掉。
            // 锁文件损坏（owner 为 null）等同于残留：进程多半是在写锁时被强杀。
            if ((!owner || !isOwnerAlive(owner)) && age > staleMs) {
                // 回收前再确认一次，防止刚被别的 waiter 换成了新锁
                const again = readLock(lockPath)
                const unchanged = owner
                    ? Boolean(again && again.token === owner.token)
                    : !again
                if (unchanged) {
                    try { removeLock(lockPath) } catch (_) { /* 删不掉就等超时，不空转 */ }
                }
            }

            if (Date.now() >= deadline) {
                throw new Error(`等待数据文件锁超时（${path.basename(file)}），可能有其他进程正在写入`)
            }
            waited = Math.min(waited ? waited * 2 : 8, 120)
            await sleep(waited)
        }

        try {
            const current = fs.existsSync(file)
                ? JSON.parse(fs.readFileSync(file, 'utf8'))
                : {}
            const next = await mutator(current)
            writeJsonAtomicSync(file, next, { mode: options.mode })
            return next
        } finally {
            // 只删除本次事务创建的锁：即使锁曾被回收/替换，也不会误删别人的锁。
            // 释放失败不改变事务结果——残留锁会在过期后由后续事务回收。
            try {
                const self = readLock(lockPath)
                if (self && self.token === token) removeLock(lockPath)
            } catch (_) { /* 释放锁失败不应把已成功的写入报成失败 */ }
        }
    })
}

module.exports = {
    writeJsonAtomicSync,
    updateJsonAtomic,
    lockPathFor
}

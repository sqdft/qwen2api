/**
 * qwen「凭据守护」（keeper）—— 常驻无头浏览器页面，持续供应短期凭据。
 *
 * 为什么必须有它（2026-10-17 实测）：
 *   chat.qwen.ai 的 FE 升到 0.3.19 后，completions 主入口换成新鉴权，依赖三样**短周期**东西：
 *     - access_token：15 分钟（payload iat→exp 正好 900 秒）
 *     - acw_tc（阿里云 WAF）：约 15 分钟
 *     - ssxmod_itna(2)：约 15 分钟
 *   因此「绑定窗口抓一次静态凭据」天然在 15 分钟后失效（实测：23:35 抓的罐，23:57 重放就 Unauthorized）。
 *   真正长效的是 cookie 里的 refresh_token（HttpOnly，30 天），页面靠它不断换新的 access_token。
 *
 * 做法：拿账号的绑定 profile 起一个无头 Chrome 停在 chat.qwen.ai，**让页面自己维护登录态与刷新**；
 *   网关按需（凭据快过期时）去页面里读 localStorage.token 与 cookie 罐。
 *   关键技巧：页面的 token 管理器只在它自己发请求时刷新，所以「刷新」靠 **reload 页面** 触发
 *   —— 应用启动时会走 ensureValidToken()，过期就换新并写回 localStorage。
 *
 * 与 miora 的区别：这里浏览器只负责**供凭据**，真正的聊天请求仍由网关 HTTP 客户端发出（延迟低、可并发）。
 * 若 HTTP 路径最终被传输层指纹拦住，再升级为「页面代理」（由页面直接发请求）。
 */
const fs = require('fs')
const path = require('path')
const { logger } = require('../../utils/logger')
const { detectBrowserPath, profileDirFor } = require('./auth')

const QWEN_URL = 'https://chat.qwen.ai/'
/** 剩余寿命低于该值时视为需要刷新（秒） */
const FRESH_MARGIN_SEC = 180
/** 页面 reload 后等待新 token 的上限 */
const TOKEN_WAIT_MS = 30000
/** 浏览器空闲多久后关闭（毫秒），避免长期占内存 */
const IDLE_CLOSE_MS = Number(process.env.QWEN_KEEPER_IDLE_MS || 5 * 60 * 1000)
/** 是否无头。若上游对无头环境敏感，可设 QWEN_KEEPER_HEADLESS=false 改为有头 */
const HEADLESS = process.env.QWEN_KEEPER_HEADLESS !== 'false'

/** email -> { accessToken, expires, cookies, updatedAt } */
const cache = new Map()
/** email -> { browser, page, idleTimer, launching } */
const runtimes = new Map()
/** email -> Promise（串行化，避免并发起多个浏览器） */
const locks = new Map()
/** email -> { until, reason } 刷新失败后的退避，避免每个请求都去拉浏览器 */
const failures = new Map()
/** 失败后多久内不再重试（毫秒） */
const FAIL_BACKOFF_MS = Number(process.env.QWEN_KEEPER_FAIL_BACKOFF_MS || 2 * 60 * 1000)
/** profile 锁文件：同一 profile 同时只允许一个浏览器（跨进程） */
const LOCK_FILENAME = '.keeper.lock'
/** 锁文件超过该时长视为残留（毫秒） */
const LOCK_STALE_MS = 10 * 60 * 1000

const decodeExp = token => {
    try {
        const part = String(token).split('.')[1]
        if (!part) return 0
        const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
        return Number(payload.exp || 0)
    } catch (_) { return 0 }
}

const isFresh = (entry, margin = FRESH_MARGIN_SEC) => Boolean(entry && entry.accessToken && entry.expires && entry.expires - Math.floor(Date.now() / 1000) > margin)

/**
 * 把刷新到的凭据立刻写回磁盘。
 *
 * 为什么必须落盘（2026-10-18 实测教训）：
 *   上游每次刷新都会**轮换** refresh_token（新的生效、旧的作废）。如果只更新内存，
 *   进程一重启就退回磁盘上的旧 token，拿旧 token 去刷新会被判「令牌已撤销」，
 *   账号直接掉线——10-17 夜里一次重启掉了 5 个账号、10-18 又掉 2 个，都是这个原因。
 */
const persistCredentials = async (account, fresh) => {
    if (!account?.email || !fresh) return
    try {
        const accountManager = require('../../utils/account')
        if (!accountManager?.dataPersistence) return
        await accountManager.dataPersistence.saveAccount(account.email, {
            qwenCookies: fresh.cookies || '',
            qwenAccessToken: fresh.accessToken,
            qwenAccessTokenExpires: fresh.expires
        })
    } catch (error) {
        logger.warn(`qwen keeper 凭据落盘失败（${account.email}）: ${error.message}`, 'QWEN')
    }
}

/** 判断进程是否还活着（用于识别残留锁） */
const isPidAlive = (pid) => {
    if (!pid || Number.isNaN(Number(pid))) return false
    try { process.kill(Number(pid), 0); return true } catch (_) { return false }
}

/**
 * 清理占用指定 profile 的残留 Chrome。
 *
 * 为什么需要：服务被强杀（kill -9 / 任务被终止）时，keeper 起的浏览器会成为孤儿进程继续
 * 占着 profile；新进程再起一个浏览器，同一个 profile 就有两个实例 → 会话被判异常并撤销。
 * 2026-10-18 实测：每次重启服务都会随机死 1-2 个账号，根因就在这里。
 */
const killOrphanBrowsers = (profileDir) => {
    if (process.platform !== 'win32' || !profileDir) return 0
    try {
        const { execFileSync } = require('child_process')
        const out = execFileSync('wmic', ['process', 'where', "name='chrome.exe'", 'get', 'commandline,processid'], {
            encoding: 'utf8', timeout: 8000, windowsHide: true
        })
        let killed = 0
        for (const line of out.split(/\r?\n/)) {
            if (!line.includes(profileDir)) continue
            const match = line.match(/(\d+)\s*$/)
            if (!match) continue
            const pid = Number(match[1])
            if (!pid || pid === process.pid) continue
            try { process.kill(pid); killed++ } catch (_) {}
        }
        return killed
    } catch (_) { return 0 }
}

const lockPathFor = (email) => path.join(profileDirFor(email), LOCK_FILENAME)

/**
 * 跨进程互斥：同一 profile 同时只允许一个 keeper 浏览器。
 *
 * 为什么必须加锁：两个实例共用同一 profile 会各自触发一次 refresh_token 轮换，
 * 后一次用的是已被轮换掉的旧值，上游判为复用 → 「令牌已撤销」。
 * （10-17 夜里 4 个账号就是这么掉的：排查脚本和 keeper 同时开了同一个 profile。）
 */
const acquireProfileLock = (email) => {
    const file = lockPathFor(email)
    try {
        if (fs.existsSync(file)) {
            let info = {}
            try { info = JSON.parse(fs.readFileSync(file, 'utf8') || '{}') } catch (_) {}
            const age = Date.now() - (Number(info.startedAt) || 0)
            const holderAlive = info.pid && Number(info.pid) !== process.pid && isPidAlive(info.pid)
            if (holderAlive && age < LOCK_STALE_MS) {
                return { ok: false, holder: info.pid }
            }
        }
        fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8')
        return { ok: true }
    } catch (error) {
        // 锁文件写不进去时不阻断主流程：宁可并发，也不要账号完全不可用
        logger.warn(`qwen keeper 写 profile 锁失败（${email}）: ${error.message}`, 'QWEN')
        return { ok: true }
    }
}

const releaseProfileLock = (email) => {
    const file = lockPathFor(email)
    try {
        if (!fs.existsSync(file)) return
        let info = {}
        try { info = JSON.parse(fs.readFileSync(file, 'utf8') || '{}') } catch (_) {}
        if (info.pid && Number(info.pid) !== process.pid) return
        fs.unlinkSync(file)
    } catch (_) {}
}

const touchIdleTimer = (email, runtime) => {
    if (runtime.idleTimer) clearTimeout(runtime.idleTimer)
    runtime.idleTimer = setTimeout(() => { closeRuntime(email, 'idle').catch(() => {}) }, IDLE_CLOSE_MS)
    if (typeof runtime.idleTimer.unref === 'function') runtime.idleTimer.unref()
}

const closeRuntime = async (email, reason = 'manual') => {
    const runtime = runtimes.get(email)
    if (!runtime) return
    runtimes.delete(email)
    if (runtime.idleTimer) clearTimeout(runtime.idleTimer)
    try { await runtime.browser.close() } catch (_) {}
    releaseProfileLock(email)
    logger.info(`qwen keeper 已关闭（${reason}）: ${email}`, 'QWEN')
}

/** 起一个停在 qwen 首页的无头浏览器（复用账号的绑定 profile，保证登录态与设备指纹一致） */
const launchRuntime = async (email) => {
    const profileDir = profileDirFor(email)
    if (!fs.existsSync(profileDir)) {
        logger.warn(`qwen keeper 跳过：账号 ${email} 没有绑定 profile（需先在面板重新绑定）`, 'QWEN')
        return null
    }
    const executablePath = detectBrowserPath()
    if (!executablePath) {
        logger.warn('qwen keeper 跳过：未找到本机 Chrome/Edge', 'QWEN')
        return null
    }
    // 同一 profile 只允许一个浏览器实例，否则两次 refresh_token 轮换会互相作废
    const lock = acquireProfileLock(email)
    if (!lock.ok) {
        logger.warn(`qwen keeper 跳过：账号 ${email} 的 profile 正被其他进程占用（pid ${lock.holder}），避免并发刷新`, 'QWEN')
        return null
    }
    // 上一次服务被强杀时可能留下孤儿浏览器，先清掉再启动
    const orphanKilled = killOrphanBrowsers(profileDir)
    if (orphanKilled) {
        logger.warn(`qwen keeper 清理了 ${orphanKilled} 个占用 profile 的残留浏览器: ${email}`, 'QWEN')
    }
    const puppeteer = require('puppeteer-core')
    let browser
    try {
        browser = await puppeteer.launch({
            executablePath,
            headless: HEADLESS,
            userDataDir: profileDir,
            defaultViewport: { width: 1280, height: 900 },
            protocolTimeout: 120000,
            args: [
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-background-timer-throttling',
                '--disable-backgrounding-occluded-windows',
                '--disable-renderer-backgrounding',
                // chat.qwen.ai 是国内服务；系统代理（Clash）节点连不上它（实测 ERR_CONNECTION_CLOSED）
                '--no-proxy-server'
            ]
        })
    } catch (error) {
        releaseProfileLock(email)
        throw error
    }
    let page
    try {
        const pages = await browser.pages()
        page = pages[0] || await browser.newPage()
    } catch (error) {
        try { await browser.close() } catch (_) {}
        releaseProfileLock(email)
        throw error
    }
    const runtime = { browser, page, idleTimer: null }
    runtimes.set(email, runtime)
    touchIdleTimer(email, runtime)
    logger.info(`qwen keeper 已启动（${HEADLESS ? '无头' : '有头'}）: ${email}`, 'QWEN')
    return runtime
}

/** 确保 runtime 存在（并发安全由 locks 保证） */
const ensureRuntime = async (email) => {
    const existing = runtimes.get(email)
    if (existing) return existing
    return await launchRuntime(email)
}

/**
 * 让页面自己把 token 刷到最新：
 * reload 会触发应用启动流程（ensureValidToken），过期即用 refresh_token 换新并写回 localStorage。
 * 读到的 token 若仍过期，说明登录态真的失效了 → 返回 null。
 *
 * 加载策略（2026-10-18 修正，顺序很重要）：
 *   1. **先不注入**直接打开页面 —— profile 里若已有登录态（刚手动登录过），页面会自己换出新鲜 token；
 *   2. 只有页面确实拿不到有效 token（会话 cookie 被 Chrome 退出时丢掉），才注入种子罐再重载一次。
 *
 * 反例（踩过两次，每次都直接撤销会话）：
 *   无条件先注入存储的 cookie 罐 → 用一份已经轮换过的旧 refresh_token 覆盖页面上的新值，
 *   上游判为「复用」→ 令牌已撤销。
 */
const refreshFromPage = async (email, runtime, seedJar) => {
    const { page } = runtime

    const gotoPage = async () => {
        try {
            await page.goto(QWEN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 })
            return true
        } catch (error) {
            logger.warn(`qwen keeper 打开页面失败: ${email} - ${error.message}`, 'QWEN')
            return false
        }
    }

    const waitFreshToken = async () => {
        const deadline = Date.now() + TOKEN_WAIT_MS
        let token = ''
        let expires = 0
        while (Date.now() < deadline) {
            try {
                const info = await page.evaluate(() => {
                    try { return { token: localStorage.getItem('token') || '' } } catch (_) { return { token: '' } }
                })
                token = info?.token || ''
                expires = decodeExp(token)
                if (expires && expires - Math.floor(Date.now() / 1000) > FRESH_MARGIN_SEC) break
            } catch (_) {}
            await new Promise(resolve => setTimeout(resolve, 1500))
        }
        return { token, expires }
    }

    if (!await gotoPage()) return null
    const { token, expires } = await waitFreshToken()

    if (!expires || expires - Math.floor(Date.now() / 1000) <= 0) {
        logger.warn(`qwen keeper 未拿到有效 token（登录态可能已失效，需重新绑定）: ${email}`, 'QWEN')
        return null
    }

    let cookies = ''
    try {
        const list = await page.cookies()
        if (Array.isArray(list) && list.length) cookies = list.map(item => `${item.name}=${item.value}`).join('; ')
    } catch (_) {}

    // 注意：这里**不再**用存储的 refresh_token 兜底补全。
    // 实测 profile 自身会持久化 refresh_token（重启浏览器后 page.cookies() 仍能读到），
    // 而补一份存储的旧值会在下一轮刷新时被判「复用」→ 会话被撤销。

    return { accessToken: token, expires, cookies }
}

/**
 * 取该账号可用的新鲜凭据（必要时拉起 keeper 刷新）。
 * 返回 null 表示拿不到（调用方应退回旧路径，不要阻断请求）。
 * @param {Object} account - 账号对象（需含 email）
 * @returns {Promise<{accessToken:string, expires:number, cookies:string}|null>}
 */
const ensureCredentials = async (account) => {
    const email = account?.email
    if (!email) return null

    const cached = cache.get(email)
    if (isFresh(cached)) {
        // 顺手把缓存写回账号对象（请求头构造读的是账号字段）
        account.qwenAccessToken = cached.accessToken
        account.qwenAccessTokenExpires = cached.expires
        if (cached.cookies) account.qwenCookies = cached.cookies
        return cached
    }

    // 刚失败过就退避，避免每个请求都去拉一次浏览器（登录失效时会变成拖垮服务的放大器）
    const failure = failures.get(email)
    if (failure && failure.until > Date.now()) return null

    // 串行化：同一账号同时只允许一个刷新流程
    const previous = locks.get(email) || Promise.resolve()
    const task = previous.catch(() => {}).then(async () => {
        const again = cache.get(email)
        if (isFresh(again)) return again
        // 记录刷新前是否已有运行中的浏览器：已有说明页面自己维护着最新的 cookie，
        // 此时**不能再注入种子罐**（见 refreshFromPage 注释，注入旧 token 会被判复用而撤销）
        const hadRuntime = runtimes.has(email)
        const runtime = await ensureRuntime(email)
        if (!runtime) {
            failures.set(email, { until: Date.now() + FAIL_BACKOFF_MS, reason: 'no-runtime' })
            // 结构性不可用（没有绑定 profile / 没装浏览器）：打标记，让轮询跳过这个账号，
            // 否则 4 个账号里只有 1 个能用时会白白浪费 3/4 的请求。
            account.credentialsUnavailable = true
            return null
        }
        touchIdleTimer(email, runtime)
        const fresh = await refreshFromPage(email, runtime, hadRuntime ? '' : account.qwenCookies)
        if (!fresh) {
            failures.set(email, { until: Date.now() + FAIL_BACKOFF_MS, reason: 'refresh-failed' })
            // 关掉浏览器：否则它会一直占着 profile 锁，后续重试既起不来新浏览器、也读不到新状态
            await closeRuntime(email, 'refresh-failed').catch(() => {})
            return null
        }
        failures.delete(email)
        cache.set(email, { ...fresh, updatedAt: Date.now() })
        account.qwenAccessToken = fresh.accessToken
        account.qwenAccessTokenExpires = fresh.expires
        if (fresh.cookies) account.qwenCookies = fresh.cookies
        // 立刻落盘：refresh_token 每次刷新都会轮换，只留内存的话重启就回滚成旧值 → 上游判「已撤销」
        await persistCredentials(account, fresh)
        // 关键判据（2026-10-17 实测 6/6 吻合）：cookie 罐里没有 refresh_token 的账号，
        // 上游在建会话时一律判 Unauthorized。这类账号必须先重新绑定拿到完整会话，
        // 否则留在轮询里只会白白制造失败。
        const hasRefreshToken = /(?:^|;\s*)refresh_token=/.test(fresh.cookies || '')
        if (!hasRefreshToken) {
            account.credentialsUnavailable = true
            logger.warn(`qwen 账号 ${email} 的会话不完整（缺 refresh_token），上游会判 Unauthorized → 已暂时跳过，需重新绑定`, 'QWEN')
        } else {
            account.credentialsUnavailable = false
        }
        logger.info(`qwen keeper 凭据已刷新: ${email}（token 剩 ${Math.round((fresh.expires - Date.now() / 1000) / 60)} 分钟，cookie ${fresh.cookies.split(';').length} 个）`, 'QWEN')
        return fresh
    })
    locks.set(email, task)
    try {
        return await task
    } catch (error) {
        logger.warn(`qwen keeper 刷新失败: ${email} - ${error.message}`, 'QWEN')
        return null
    } finally {
        if (locks.get(email) === task) locks.delete(email)
    }
}

/** 供面板/诊断查看 */
const getKeeperStatus = () => {
    const out = []
    for (const [email, entry] of cache.entries()) {
        out.push({
            email,
            hasAccessToken: Boolean(entry.accessToken),
            expiresInSeconds: entry.expires ? entry.expires - Math.floor(Date.now() / 1000) : 0,
            cookieCount: entry.cookies ? entry.cookies.split(';').length : 0,
            browserRunning: runtimes.has(email),
            updatedAt: entry.updatedAt || null
        })
    }
    return out
}

/** 进程退出 / 服务关闭时清理 */
const shutdown = async () => {
    for (const email of [...runtimes.keys()]) await closeRuntime(email, 'shutdown')
}

/** 清掉某账号的缓存与失败标记，强制下次 ensureCredentials 走一次真实刷新（诊断用） */
const invalidate = (email) => {
    cache.delete(email)
    failures.delete(email)
    return true
}

/**
 * 启动时给「拿不到可用凭据」的账号打上不可用标记，轮询直接跳过。
 *  1. 没有绑定 profile → keeper 无从刷新；
 *  2. 存下来的 cookie 罐缺 refresh_token → 上游建会话必判 Unauthorized（实测 6/6 吻合）。
 * 重新绑定会创建 profile 并写入完整会话，届时标记会被清除。
 * @param {Array<Object>} accounts
 */
const flagAccountsWithoutProfile = (accounts) => {
    if (!Array.isArray(accounts)) return
    for (const account of accounts) {
        if (!account?.email) continue
        try {
            if (!fs.existsSync(profileDirFor(account.email))) {
                account.credentialsUnavailable = true
                continue
            }
            const jar = typeof account.qwenCookies === 'string' ? account.qwenCookies : ''
            if (jar && !/(?:^|;\s*)refresh_token=/.test(jar)) {
                account.credentialsUnavailable = true
            }
        } catch (_) {}
    }
}

module.exports = { ensureCredentials, getKeeperStatus, shutdown, closeRuntime, invalidate, flagAccountsWithoutProfile }

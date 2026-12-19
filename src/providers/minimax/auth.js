const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const pool = require('./pool.js')
const { prepareAccount } = require('./client.js')
const { parseJwtPayload } = require('./client.js')
const { logger } = require('../../utils/logger')

// 30 分钟：注册新账号/找验证码邮件经常超过 10 分钟，超时不应打断正在操作的用户
const LOGIN_TIMEOUT_MS = 30 * 60 * 1000
const PROFILE_PARENT = path.join(__dirname, '../../../.tmp')
// 区域决定绑定的站点与代理策略：
// global → agent.minimax.io，窗口走系统代理（国际站需要境外出口）
// cn     → agent.minimax.cn，窗口强制直连（国内站直连即可，代理反而触发风控）
const REGION = String(process.env.MINIMAX_REGION || 'global').toLowerCase() === 'cn' ? 'cn' : 'global'
// 专属 profile 根目录：每个账号一个常驻 profile（含登录态），供「打开网页」签到使用
const PROFILES_DIR = path.join(PROFILE_PARENT, 'minimax-profiles')
// 旧版固定绑定 profile：仅用于一次性迁移到账号名下，绑定流程不再复用它（否则永远自动登录旧账号，没机会登新账号）
const LEGACY_BINDING_PROFILE_DIR = path.join(PROFILE_PARENT, REGION === 'cn' ? 'minimax-binding-profile' : 'minimax-binding-profile-global')
const MINIMAX_LOGIN_URL = REGION === 'cn' ? 'https://agent.minimax.cn/' : 'https://agent.minimax.io/'
const BROWSER_CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
]

const session = { state: 'idle', phase: null, message: '', startedAt: null, finishedAt: null, profileDir: null, timeoutTimer: null, child: null }
const detectBrowserPath = () => BROWSER_CANDIDATES.find(item => item && fs.existsSync(item)) || null
const clearTimer = () => { if (session.timeoutTimer) clearTimeout(session.timeoutTimer); session.timeoutTimer = null }
const safeRemove = dir => { if (!dir) return; try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }) } catch (_) {} }
const stopBrowser = () => {
    if (!session.child) return
    try { session.child.kill() } catch (_) {}
    session.child = null
}
const finish = (state, message) => {
    clearTimer()
    // 超时不杀窗口：用户可能还在注册/等验证邮件，窗口留给用户自己关；只收尾面板会话状态
    if (state !== 'timeout') stopBrowser()
    session.state = state; session.phase = null; session.message = message; session.finishedAt = Date.now()
    // 任何收尾都不删 profile：绑定成功的随后归属账号；取消/超时/出错的成为孤儿，
    // 由下次绑定时 sweepOrphanBindProfiles 统一清扫（用户可能还开着窗口，删了会丢登录态）
    session.profileDir = null
}

/** 清扫孤儿绑定 profile：bind-* 且不被任何账号引用、也不是当前会话正在用的目录 */
const sweepOrphanBindProfiles = () => {
    try {
        if (!fs.existsSync(PROFILES_DIR)) return
        const referenced = new Set(pool.getAllAccounts().map(account => account.profileDir).filter(Boolean))
        for (const name of fs.readdirSync(PROFILES_DIR)) {
            if (!/^bind-/.test(name)) continue
            const full = path.join(PROFILES_DIR, name)
            if (referenced.has(full) || full === session.profileDir) continue
            safeRemove(full)
        }
    } catch (_) {}
}
const looksLikeJwt = value => typeof value === 'string' && /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(value.trim())
const asString = value => typeof value === 'string' ? value : ''

/** 通过 CDP 读取页面真实存储与运行时环境（localStorage/sessionStorage/location/屏幕参数） */
const collectBrowserRuntime = async profileDir => {
    const portFile = path.join(profileDir, 'DevToolsActivePort')
    if (!fs.existsSync(portFile)) return null
    const port = Number(fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0])
    if (!port) return null
    try {
        const puppeteer = require('puppeteer-core')
        const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null, protocolTimeout: 8000 })
        const pages = await browser.pages()
        let runtime = null
        for (const page of pages) {
            try {
                const data = await page.evaluate(() => {
                    const local = {}
                    for (let i = 0; i < localStorage.length; i++) { const key = localStorage.key(i); local[key] = localStorage.getItem(key) }
                    const sessionData = {}
                    for (let i = 0; i < sessionStorage.length; i++) { const key = sessionStorage.key(i); sessionData[key] = sessionStorage.getItem(key) }
                    return {
                        local, sessionData,
                        url: location.href,
                        screenWidth: window.screen?.width || 0,
                        screenHeight: window.screen?.height || 0,
                        deviceMemory: Number(navigator.deviceMemory) || 0,
                        cpuCoreNum: Number(navigator.hardwareConcurrency) || 0,
                        browserLanguage: navigator.language || '',
                        browserPlatform: navigator.platform || ''
                    }
                })
                if (!runtime) runtime = data
                else { runtime.local = { ...runtime.local, ...data.local }; runtime.sessionData = { ...runtime.sessionData, ...data.sessionData } }
            } catch (_) {}
        }
        try { await browser.disconnect() } catch (_) {}
        return runtime
    } catch (_) { return null }
}

/** LevelDB 兜底扫描：窗口已关或 CDP 不可用时，从磁盘存储里捞 JWT 与关键字段 */
const collectProfileText = profileDir => {
    const files = []
    const walk = dir => {
        let entries = []
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (_) { return }
        for (const entry of entries) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) walk(full)
            else if (/\.log$|\.ldb$|^CURRENT$|^MANIFEST-/.test(entry.name)) files.push(full)
        }
    }
    walk(path.join(profileDir, 'Default', 'Local Storage', 'leveldb'))
    return files.map(file => { try { return fs.readFileSync(file).toString('utf8') } catch (_) { return '' } }).join('\n')
}

const pickJwt = (text, preferredKey) => {
    if (preferredKey) {
        const escaped = preferredKey.replace(/[.*?+${}()|[\]\\]/g, '\\$&')
        const direct = text.match(new RegExp(`[\"']?${escaped}[\"']?\\s*[:=]\\s*[\"']?(eyJ[\\w-]+\\.[\\w-]+\\.[\\w-]*)`, 'i'))
        if (direct) return direct[1]
    }
    const all = text.match(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g) || []
    const meaningful = all.filter(token => {
        const payload = parseJwtPayload(token)
        return payload && (payload.user_id || payload.sub || payload.uid || payload.exp)
    })
    return meaningful.sort((a, b) => b.length - a.length)[0] || all.sort((a, b) => b.length - a.length)[0] || ''
}

const extractIdentity = async profileDir => {
    const runtime = await collectBrowserRuntime(profileDir)
    const text = `${runtime ? JSON.stringify(runtime.local) + '\n' + JSON.stringify(runtime.sessionData) + '\n' + runtime.url : ''}\n${collectProfileText(profileDir)}`
    if (!text.trim()) return { error: '登录窗口还没有产生站点数据，请确认已打开 MiniMax Agent 页面并完成登录' }

    // 现役网页客户端把 JWT 存在 localStorage._token；优先精确取，兜底再做全量 JWT 扫描
    const token = looksLikeJwt(runtime?.local?._token) ? runtime.local._token.trim() : pickJwt(text, '_token')
    if (!token) return { error: '未找到 MiniMax 登录凭据（localStorage._token）。请确认已在页面完成登录（可用微信扫码，避开滑块验证）后重试' }
    const payload = parseJwtPayload(token) || {}

    // uuid/device_id/user_id 均由令牌池自动生成或向上游查询，绑定只关心 token
    let agentId = ''
    const urlMatch = (runtime?.url || '').match(/\/agent\/([A-Za-z0-9_-]{6,})/)
    if (urlMatch) agentId = urlMatch[1]

    const identity = { token, agentId, region: REGION }
    // 记录绑定窗口实际落地的域名（站点会迁移：minimaxi.com → minimax.cn），API 请求跟随它
    try { if (runtime?.url) identity.baseUrl = new URL(runtime.url).origin } catch (_) {}
    if (runtime?.screenWidth) identity.screenWidth = runtime.screenWidth
    if (runtime?.screenHeight) identity.screenHeight = runtime.screenHeight
    if (runtime?.cpuCoreNum) identity.cpuCoreNum = runtime.cpuCoreNum
    if (runtime?.deviceMemory) identity.deviceMemory = runtime.deviceMemory
    if (runtime?.browserLanguage) identity.browserLanguage = runtime.browserLanguage
    if (runtime?.browserPlatform) identity.browserPlatform = runtime.browserPlatform
    const email = asString(payload.email) || asString(payload.account)
    const displayName = asString(payload.nickname) || asString(payload.name) || (email ? email.split('@')[0] : '')
    return { identity, email, displayName }
}

const startMinimaxBinding = () => {
    if (session.state === 'waiting_login') return { ok: false, error: '已有 MiniMax 绑定会话进行中' }
    const browserPath = detectBrowserPath()
    if (!browserPath) return { ok: false, error: '未找到本机 Chrome 或 Edge，无法打开 MiniMax 登录窗口' }
    // 先清扫上一次绑定遗留的孤儿 profile，再开全新目录
    sweepOrphanBindProfiles()
    // 每次绑定开全新 profile：窗口是未登录状态，不会被上一次的登录态自动顶号，可直接登录新账号
    const profileDir = path.join(PROFILES_DIR, `bind-${Date.now()}`)
    try { fs.mkdirSync(profileDir, { recursive: true }) } catch (error) { return { ok: false, error: `创建 MiniMax 登录 profile 失败: ${error.message}` } }
    // global：保留系统代理（国际站需要境外出口）；cn：强制直连（代理触发风控且劫持微信本机桥接）
    const proxyArgs = REGION === 'cn' ? ['--no-proxy-server'] : []
    const args = [`--user-data-dir=${profileDir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', ...proxyArgs, '--disable-background-timer-throttling', '--window-size=1280,860', `--app=${MINIMAX_LOGIN_URL}`]
    session.profileDir = profileDir
    try {
        // detached:true 让 Chrome 独立于服务进程组：服务重启/退出不连坐窗口，窗口关闭也不向服务发信号
        session.child = spawn(browserPath, args, { detached: true, stdio: 'ignore' })
        session.child.unref()
        session.child.once('error', error => { if (session.state === 'waiting_login') finish('error', `MiniMax 登录窗口启动失败: ${error.message}`) })
        // 用户直接关掉窗口时 Chrome 进程退出：清理会话，允许重新发起绑定
        session.child.once('exit', () => { if (session.state === 'waiting_login') finish('cancelled', 'MiniMax 登录窗口已关闭，请重新绑定') })
    } catch (error) { session.profileDir = null; return { ok: false, error: `MiniMax 登录窗口启动失败: ${error.message}` } }
    session.state = 'waiting_login'; session.phase = 'login'; session.message = '已打开独立 MiniMax 登录窗口（全新空白 profile），请登录目标账号后回到面板确认'; session.startedAt = Date.now(); session.finishedAt = null
    clearTimer(); session.timeoutTimer = setTimeout(() => { if (session.state === 'waiting_login') finish('timeout', 'MiniMax 绑定等待超时（窗口已保留），请重新点击「绑定账号」') }, LOGIN_TIMEOUT_MS)
    logger.info('MiniMax 独立网页登录窗口已启动（全新 profile，可直接登录新账号）', 'MINIMAX')
    return { ok: true, phase: 'login', message: session.message }
}

/** 绑定成功后把本次临时 profile 收归账号名下（目录改名为账号 id），作为「打开网页」的常驻登录态 */
const attributeProfile = async (accountId, bindDir) => {
    const targetDir = path.join(PROFILES_DIR, accountId)
    let finalDir = ''
    // Chrome 刚被关闭可能还占着文件锁，改名重试几次；实在失败就保留原目录路径
    for (let attempt = 0; attempt < 4 && !finalDir; attempt++) {
        try {
            fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
            fs.renameSync(bindDir, targetDir)
            finalDir = targetDir
        } catch (_) { await new Promise(resolve => setTimeout(resolve, 900)) }
    }
    if (!finalDir) finalDir = bindDir
    pool.patchIdentity(accountId, { profileDir: finalDir })
    logger.info(`MiniMax 账号网页 profile 已就位: ${finalDir}`, 'MINIMAX')
}

const confirmMinimaxLogin = async () => {
    if (session.state !== 'waiting_login' || !session.profileDir) return { ok: false, error: '当前没有进行中的 MiniMax 绑定会话' }
    const bindDir = session.profileDir
    const extracted = await extractIdentity(bindDir)
    if (extracted.error) { session.message = extracted.error; return { ok: false, error: extracted.error } }
    const result = pool.addAccount(extracted.identity.token, { ...extracted.identity, email: extracted.email, displayName: extracted.displayName, source: 'browser' })
    if (!result.ok) { finish('error', `MiniMax 凭据入池失败: ${result.error}`); return result }
    // 入池即自动准备：user/info 拿 realUserID，agent 列表拿 agentId（失败不阻断绑定，首次请求会再试）
    let prepareNote = ''
    try {
        const info = await prepareAccount(pool.getAllAccounts().find(item => item.id === result.account.id))
        prepareNote = info?.agentId ? '，账号已就绪' : '，agentId 未发现（首次请求时会重试）'
    } catch (error) {
        prepareNote = `，自动准备失败（${error.message}），首次请求时会重试`
    }
    logger.success(`MiniMax 网页账号绑定成功${extracted.email ? `: ${extracted.email}` : ''}`, 'MINIMAX')
    finish('success', `MiniMax 账号绑定成功${extracted.email ? `：${extracted.email}` : ''}${prepareNote}`)
    // 窗口已关闭，把本次绑定的全新 profile 收归账号名下（后续「打开网页」签到用）
    await attributeProfile(result.account.id, bindDir)
    // 新账号入池立刻纳入签到（当天还没签的马上补）
    require('./checkin.js').runDueCheckins().catch(() => {})
    return { ok: true, account: result.account }
}

const cancelMinimaxBinding = () => { if (session.state !== 'waiting_login') return { ok: false, error: '当前没有进行中的 MiniMax 绑定会话' }; finish('cancelled', 'MiniMax 绑定已取消'); return { ok: true } }
const getMinimaxBindingStatus = () => ({ state: session.state, phase: session.phase, message: session.message, startedAt: session.startedAt, finishedAt: session.finishedAt })

/** 打开账号网页前清理纯缓存目录：登录态所在的 Local Storage/Cookies/Session Storage/IndexedDB 绝不触碰 */
const PROFILE_CACHE_NAMES = ['Cache', 'Code Cache', 'GPUCache', 'Media Cache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache', 'GrShaderCache', 'GraphiteDawnCache', 'Crashpad']
const cleanProfileCache = async profileDir => {
    // 该 profile 有 Chrome/Edge 正在运行时跳过（避免边运行边删）
    try {
        const { spawnSync } = require('child_process')
        const escaped = profileDir.replace(/'/g, "''")
        const check = spawnSync('powershell', ['-NoProfile', '-Command',
            `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' or Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${escaped}*' } | Measure-Object | Select-Object -ExpandProperty Count`],
            { encoding: 'utf8', timeout: 15_000 })
        if (Number(String(check.stdout).trim()) > 0) return { skipped: true, removed: [] }
    } catch (_) {}
    const removed = []
    const removeDir = dir => {
        if (!fs.existsSync(dir)) return
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); removed.push(path.relative(profileDir, dir)) } catch (_) {}
    }
    for (const name of PROFILE_CACHE_NAMES) {
        removeDir(path.join(profileDir, name))
        removeDir(path.join(profileDir, 'Default', name))
    }
    // Service Worker 只清缓存子目录（注册保留，站点自动重新拉取资源）
    removeDir(path.join(profileDir, 'Default', 'Service Worker', 'CacheStorage'))
    removeDir(path.join(profileDir, 'Default', 'Service Worker', 'ScriptCache'))
    return { skipped: false, removed }
}

/** 打开某账号的 MiniMax 网页窗口（用该账号专属 profile，保留登录态，便于每天签到领额度） */
const openMinimaxWeb = async accountId => {
    const account = pool.getAllAccounts().find(item => item.id === accountId)
    if (!account) return { ok: false, error: 'MiniMax 账号不存在' }
    if (!account.profileDir || !fs.existsSync(account.profileDir)) return { ok: false, error: '该账号还没有关联的浏览器 profile，请走一次「绑定账号」生成' }
    const browserPath = detectBrowserPath()
    if (!browserPath) return { ok: false, error: '未找到本机 Chrome 或 Edge，无法打开 MiniMax 网页窗口' }
    // 拉起窗口前先清纯缓存目录，profile 不随使用无限膨胀（登录态不受影响）
    const cleaned = await cleanProfileCache(account.profileDir)
    if (cleaned.removed.length) logger.info(`已清理账号网页缓存（${cleaned.removed.length} 个目录）: ${account.display_name}`, 'MINIMAX')
    // 代理策略与绑定窗口一致；保留 CDP 调试端口，便于后续抓取签到接口
    const proxyArgs = REGION === 'cn' ? ['--no-proxy-server'] : []
    const args = [`--user-data-dir=${account.profileDir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', ...proxyArgs, '--disable-background-timer-throttling', '--window-size=1280,860', `--app=${MINIMAX_LOGIN_URL}`]
    try {
        const child = spawn(browserPath, args, { detached: true, stdio: 'ignore' })
        child.unref()
        child.once('error', error => logger.warn(`MiniMax 网页窗口启动失败: ${error.message}`, 'MINIMAX'))
    } catch (error) { return { ok: false, error: `MiniMax 网页窗口启动失败: ${error.message}` } }
    logger.info(`已打开 MiniMax 网页窗口（账号 ${account.display_name}，专属 profile）`, 'MINIMAX')
    return { ok: true, message: '已打开该账号的 MiniMax 网页窗口（带登录态，可直接签到）' }
}

/** 删除账号时清理其网页 profile（尽力而为；Chrome 还开着时可能残留，不影响功能） */
const cleanupProfileDir = dir => { if (dir && dir.startsWith(PROFILES_DIR)) setTimeout(() => safeRemove(dir), 2000) }

// 一次性迁移：旧固定绑定 profile 收归当前唯一还没分配 profile 的账号（老账号由此获得「打开网页」登录态）
const migrateLegacyProfile = async () => {
    try {
        if (!fs.existsSync(LEGACY_BINDING_PROFILE_DIR)) return
        await pool.ready()
        const accounts = pool.getAllAccounts()
        // 只有池里恰好一个账号且它没有 profile 时归属关系才是明确的；其余情况保持不动
        if (accounts.length !== 1 || accounts[0].profileDir) return
        const targetDir = path.join(PROFILES_DIR, accounts[0].id)
        if (fs.existsSync(targetDir)) { pool.patchIdentity(accounts[0].id, { profileDir: targetDir }); return }
        fs.mkdirSync(PROFILES_DIR, { recursive: true })
        fs.cpSync(LEGACY_BINDING_PROFILE_DIR, targetDir, { recursive: true })
        pool.patchIdentity(accounts[0].id, { profileDir: targetDir })
        logger.info(`已把旧绑定 profile 迁移为账号专属网页 profile: ${targetDir}`, 'MINIMAX')
    } catch (error) {
        logger.warn(`旧绑定 profile 迁移跳过（不影响使用）: ${error.message}`, 'MINIMAX')
    }
}
migrateLegacyProfile()
// 启动时顺带清扫上次会话遗留的孤儿绑定目录
pool.ready().then(sweepOrphanBindProfiles).catch(() => {})

module.exports = { startMinimaxBinding, confirmMinimaxLogin, cancelMinimaxBinding, getMinimaxBindingStatus, extractIdentity, openMinimaxWeb, cleanupProfileDir }

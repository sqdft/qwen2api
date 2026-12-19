/**
 * qwen 网页账号「重新绑定」模块。
 *
 * 用途：已入池的 qwen 账号凭据失效（令牌过期 / 触发风控）时，打开一个独立登录窗口，
 * 用户人工完成登录与安全验证，确认后从页面提取 JWT，由路由层按 email 原地替换该账号凭据
 * ——不新增账号，不产生重复。
 *
 * 与 Kimi / MiniMax 的绑定模块保持同一交互与实现风格（独立窗口 + CDP 读 localStorage +
 * LevelDB 兜底）。差异点：
 *  1. profile 按账号隔离且**持久保留**（.tmp/qwen-binding-profile-<email hash>）。
 *     稳定设备指纹有助于降低阿里云风控触发概率；同一账号重复绑定无需重新登录。
 *  2. 确认时校验「登录账号 == 目标账号」，防止把 A 的凭据写到 B 上。
 *  3. 不做程序化登录：qwen 已启用安全验证，人工窗口是唯一稳妥路径。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawn } = require('child_process')
const { logger } = require('../../utils/logger')

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
const PROFILE_PARENT = path.join(__dirname, '../../../.tmp')
const QWEN_LOGIN_URL = 'https://chat.qwen.ai/'
const BROWSER_CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
]

const session = {
    state: 'idle', phase: null, message: '', startedAt: null, finishedAt: null,
    profileDir: null, timeoutTimer: null, child: null, targetEmail: null
}

const detectBrowserPath = () => BROWSER_CANDIDATES.find(item => item && fs.existsSync(item)) || null
const clearTimer = () => { if (session.timeoutTimer) clearTimeout(session.timeoutTimer); session.timeoutTimer = null }

/**
 * 优雅关闭绑定窗口：走 CDP 的 Browser.close，让 Chrome 把 cookie / localStorage 正常落盘。
 * 直接 child.kill() 会丢刚写入的登录态——实测后果是"绑定成功但 keeper 打开时显示未登录"，
 * 因为登录瞬间写入的 cookie 还留在内存缓冲里没刷到磁盘。
 */
const gracefulCloseBrowser = async profileDir => {
    try {
        if (!profileDir) return false
        const portFile = path.join(profileDir, 'DevToolsActivePort')
        if (!fs.existsSync(portFile)) return false
        const port = Number(fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0])
        if (!port) return false
        const puppeteer = require('puppeteer-core')
        const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, protocolTimeout: 8000 })
        await browser.close()
        return true
    } catch (_) { return false }
}

const stopBrowser = () => {
    if (!session.child) return
    const child = session.child
    const profileDir = session.profileDir
    session.child = null
    // 登录态落盘有两个坑，都必须等：
    //  1) Chrome 的 localStorage 走 LevelDB 批量提交，约 5 秒才刷一次盘；
    //  2) cookie 也分批写。登录后立刻关窗 → profile 里既没有 token 也没有 refresh_token，
    //     之后 keeper 打开就是"未登录"（实测 3 个账号中招）。
    // 因此先等 6 秒，再走 CDP Browser.close 优雅关闭，最后兜底 kill。
    setTimeout(() => {
        gracefulCloseBrowser(profileDir)
            .catch(() => false)
            .finally(() => { try { child.kill() } catch (_) {} })
    }, 6000)
}
/** 结束当前会话。keepProfile=true 时保留 profile（qwen 持久 profile 策略，默认保留） */
const finish = (state, message, keepProfile = true) => {
    clearTimer()
    stopBrowser()
    session.state = state
    session.phase = null
    session.message = message
    session.finishedAt = Date.now()
    if (!keepProfile && session.profileDir) {
        try { fs.rmSync(session.profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }) } catch (_) {}
        session.profileDir = null
    }
}

const decodeJwtPayload = token => {
    try {
        const part = String(token).split('.')[1]
        return part ? JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) : null
    } catch (_) { return null }
}
/** qwen 网页令牌即 JWT：三段式且 payload 可解析出 exp */
const looksLikeJwt = value => {
    if (typeof value !== 'string') return false
    const text = value.trim()
    if (text.split('.').length !== 3 || text.length < 40 || /^https?:/i.test(text)) return false
    const payload = decodeJwtPayload(text)
    return Boolean(payload && payload.exp)
}

/** profile 目录按账号隔离并持久保留（稳定设备指纹，降低风控概率） */
const profileDirFor = email => {
    const hash = crypto.createHash('sha256').update(String(email || 'default').toLowerCase()).digest('hex').slice(0, 12)
    return path.join(PROFILE_PARENT, `qwen-binding-profile-${hash}`)
}

/** LevelDB 兜底：窗口被关闭 / CDP 不可用时从 profile 原始文件里扫 JWT */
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
const scanJwtFromText = text => {
    const matches = String(text || '').match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g) || []
    return matches.find(looksLikeJwt) || ''
}

/** 优先 CDP 读真实 localStorage；失败再退到 LevelDB 文本扫描 */
const extractFromBrowser = async profileDir => {
    try {
        const portFile = path.join(profileDir, 'DevToolsActivePort')
        if (!fs.existsSync(portFile)) return null
        const port = Number(fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0])
        if (!port) return null
        const puppeteer = require('puppeteer-core')
        const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null, protocolTimeout: 5000 })
        const pages = await browser.pages()
        const storages = []
        let cookies = ''
        for (const page of pages) {
            try {
                const data = await page.evaluate(() => {
                    const out = {}
                    for (let i = 0; i < localStorage.length; i++) { const key = localStorage.key(i); out[key] = localStorage.getItem(key) }
                    return { url: location.href, data: out }
                })
                storages.push(data)
                // 顺带抓一次 cookie 罐：上游反爬（阿里云 WAF）要求带真实 cookie 链，
                // 自造的 ssxmod_itna(2) 已不足以通过校验。
                if (!cookies && /qwen\.(ai|com)/.test(data.url || '')) {
                    const list = await page.cookies()
                    if (Array.isArray(list) && list.length) {
                        cookies = list.map(item => `${item.name}=${item.value}`).join('; ')
                    }
                }
            } catch (_) {}
        }
        try { await browser.disconnect() } catch (_) {}
        return { storages, cookies }
    } catch (_) { return null }
}

/**
 * 提取 qwen 登录凭据。
 * chat.qwen.ai 为 OpenWebUI 架构，JWT 存在 localStorage.token（兼容 access_token / _token 命名）。
 */
const extractCredentials = async profileDir => {
    const extracted = await extractFromBrowser(profileDir)
    const storages = Array.isArray(extracted) ? extracted : (extracted?.storages || [])
    const cookies = Array.isArray(extracted) ? '' : (extracted?.cookies || '')
    let token = ''
    // 1) 结构化读取：优先 qwen 页面，其次任意页面
    if (Array.isArray(storages) && storages.length) {
        const ordered = [...storages].sort((a, b) => (/qwen\.(ai|com)/.test(b?.url || '') ? 1 : 0) - (/qwen\.(ai|com)/.test(a?.url || '') ? 1 : 0))
        for (const entry of ordered) {
            const data = entry?.data || {}
            const candidate = ['token', 'access_token', '_token'].map(key => data[key]).find(looksLikeJwt)
            if (candidate) { token = candidate; break }
        }
    }
    // 2) 兜底：LevelDB 原始文本扫描
    if (!token) token = scanJwtFromText(collectProfileText(profileDir))
    if (!token) {
        return { error: '未找到 qwen 登录凭据（localStorage.token）。请确认已在弹出的窗口中完成登录（含安全验证）后重试' }
    }
    const payload = decodeJwtPayload(token) || {}
    const email = String(payload.email || payload.user_email || payload.preferred_username || '').trim()
    return { token, email, expires: Number(payload.exp || 0), cookies }
}

/**
 * 启动绑定窗口。email 为目标账号（已入池），用于校验与 profile 隔离。
 */
const startQwenBinding = (email) => {
    if (session.state === 'waiting_login') {
        return { ok: false, error: `已有 qwen 绑定会话进行中${session.targetEmail ? `（目标账号 ${session.targetEmail}）` : ''}，请先确认或取消` }
    }
    const browserPath = detectBrowserPath()
    if (!browserPath) return { ok: false, error: '未找到本机 Chrome 或 Edge，无法打开 qwen 登录窗口' }
    const profileDir = profileDirFor(email)
    try { fs.mkdirSync(profileDir, { recursive: true }) } catch (error) {
        return { ok: false, error: `创建 qwen 登录 profile 失败: ${error.message}` }
    }
    const args = [
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-port=0',
        '--no-first-run', '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--window-size=1100,800',
        // chat.qwen.ai 是国内服务，且本机系统代理（Clash）的节点往往连不上它
        // （实测 ERR_CONNECTION_CLOSED）。绑定窗口必须绕开系统代理直连，
        // 否则窗口只会停在 chrome-error 页，用户根本没法登录。
        '--no-proxy-server',
        `--app=${QWEN_LOGIN_URL}`
    ]
    try {
        session.child = spawn(browserPath, args, { detached: false, stdio: 'ignore' })
        session.child.once('error', error => {
            if (session.state === 'waiting_login') finish('error', `qwen 登录窗口启动失败: ${error.message}`)
        })
    } catch (error) {
        return { ok: false, error: `qwen 登录窗口启动失败: ${error.message}` }
    }
    session.state = 'waiting_login'
    session.phase = 'login'
    session.message = `已打开独立登录窗口${email ? `（目标账号 ${email}）` : ''}，请在该窗口登录并完成安全验证，然后回到面板点击「我已登录，开始绑定」`
    session.startedAt = Date.now()
    session.finishedAt = null
    session.profileDir = profileDir
    session.targetEmail = email || null
    clearTimer()
    session.timeoutTimer = setTimeout(() => {
        if (session.state === 'waiting_login') finish('timeout', 'qwen 绑定超时，请重新发起')
    }, LOGIN_TIMEOUT_MS)
    logger.info(`qwen 独立登录窗口已启动（目标账号 ${email || '未指定'}）`, 'QWEN')
    return { ok: true, phase: 'login', message: session.message, profileDir }
}

/** 确认绑定：提取凭据并校验目标账号一致性（写入账号池由路由层完成） */
const confirmQwenLogin = async () => {
    if (session.state !== 'waiting_login' || !session.profileDir) {
        return { ok: false, error: '当前没有进行中的 qwen 绑定会话' }
    }
    const extracted = await extractCredentials(session.profileDir)
    if (extracted.error) {
        session.message = extracted.error
        return { ok: false, error: extracted.error }
    }
    if (!extracted.expires) {
        const error = '提取到的令牌缺少有效期，无法确认登录状态，请确认页面已完成登录后重试'
        session.message = error
        return { ok: false, error }
    }
    const target = session.targetEmail
    if (target && extracted.email && target.toLowerCase() !== extracted.email.toLowerCase()) {
        const error = `登录的账号（${extracted.email}）与目标账号（${target}）不一致，请在该窗口登录正确的账号后重试`
        session.message = error
        return { ok: false, error }
    }
    return { ok: true, email: extracted.email || target || '', token: extracted.token, expires: extracted.expires, cookies: extracted.cookies || '' }
}

const cancelQwenBinding = () => {
    if (session.state !== 'waiting_login') return { ok: false, error: '当前没有进行中的 qwen 绑定会话' }
    finish('cancelled', 'qwen 绑定已取消')
    return { ok: true }
}

/**
 * 路由层在凭据成功写入账号后调用：结束会话并关闭登录窗口。
 * 不做这一步的话会话会永远停在 waiting_login —— 窗口不关，且下一次绑定会被拒绝。
 */
const completeQwenBinding = (message) => {
    finish('success', message || 'qwen 绑定成功，登录窗口已关闭')
    return { ok: true }
}

const getQwenBindingStatus = () => ({
    state: session.state,
    phase: session.phase,
    message: session.message,
    startedAt: session.startedAt,
    finishedAt: session.finishedAt,
    targetEmail: session.targetEmail
})

module.exports = { startQwenBinding, confirmQwenLogin, cancelQwenBinding, completeQwenBinding, getQwenBindingStatus, extractCredentials, detectBrowserPath, profileDirFor }

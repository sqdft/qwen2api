const fs = require('fs')
const path = require('path')
const { randomUUID } = require('crypto')
const { logger } = require('../../utils/logger')
const { getZaiBaseUrl, decodeZaiJwt } = require('./protocol.js')
const { bindingLog } = require('./binding-log.js')
const pool = require('./pool.js')

/**
 * z.ai 账号绑定 —— 真实浏览器登录 + 页面凭据提取
 *
 * 绑定阶段只让用户在真实 Chrome/Edge 窗口里完成登录和验证；服务端不代填
 * 账号密码，也不尝试绕过验证码。登录完成后，从同一个页面读取 localStorage
 * token、监听 Authorization，并读取 Cookie 入池。认证结束后关闭登录窗口，
 * 保存 Profile；聊天浏览器使用独立目录，在后续请求中按需启动。
 */

const LOGIN_PHASE_TIMEOUT_MS = 10 * 60 * 1000
const CONFIRM_PHASE_TIMEOUT_MS = 2 * 60 * 1000
const CREDENTIAL_POLL_TIMEOUT_MS = 20 * 1000
const CREDENTIAL_POLL_INTERVAL_MS = 1500
const PROFILE_DIR = path.join(__dirname, '../../../.tmp/zai-binding-profile')

const sanitizeBrowserDiagnostic = value => String(value || '')
    .replace(/\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/g, '[redacted-jwt]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[redacted-email]')
    .slice(0, 400)

const sanitizeBrowserUrl = value => {
    try {
        const url = new URL(value)
        return `${url.origin}${url.pathname}`
    } catch (_) {
        return '(unavailable)'
    }
}

const BROWSER_CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
]

const detectBrowserPath = () => BROWSER_CANDIDATES.find(candidate => {
    try { return candidate && fs.existsSync(candidate) } catch (_) { return false }
}) || null

const isGuestIdentity = (email, userId) => {
    const normalizedEmail = String(email || '').trim().toLowerCase()
    const normalizedUserId = String(userId || '').trim().toLowerCase()
    return normalizedEmail.endsWith('@guest.com')
        || normalizedEmail.startsWith('guest-')
        || normalizedEmail.startsWith('guest_')
        || normalizedUserId.startsWith('guest-')
}

const session = {
    state: 'idle',
    phase: null,
    startedAt: null,
    finishedAt: null,
    message: '',
    boundEmail: null,
    profileDir: null,
    timeoutTimer: null,
    browser: null,
    page: null,
    networkToken: '',
    guestSeen: false,
    completing: false
}

const clearTimers = () => {
    if (session.timeoutTimer) {
        clearTimeout(session.timeoutTimer)
        session.timeoutTimer = null
    }
}

const cleanupProfile = (profileDir) => {
    const resolved = path.resolve(profileDir)
    if (path.dirname(resolved) !== path.dirname(PROFILE_DIR)
        || !path.basename(resolved).startsWith(path.basename(PROFILE_DIR))) {
        throw new Error('拒绝清理登录目录之外的路径')
    }
    try {
        fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
    } catch (error) {
        bindingLog('WARN', `清理登录 profile 失败（窗口可能未关闭，下次绑定启动时重试）: ${profileDir}`, error.message)
    }
}

const closeLoginBrowser = async () => {
    const browser = session.browser
    session.browser = null
    session.page = null
    session.networkToken = ''
    if (browser) await browser.close().catch(() => null)
}

const finishSession = (state, message, boundEmail = null, keepProfile = false) => {
    clearTimers()
    session.state = state
    session.phase = null
    session.message = message || ''
    session.finishedAt = Date.now()
    if (boundEmail) session.boundEmail = boundEmail
    bindingLog(state === 'error' ? 'ERROR' : 'INFO', `绑定会话结束: state=${state} — ${message || '(无消息)'}`, {
        boundEmail: boundEmail || session.boundEmail || null,
        durationMs: session.startedAt ? Date.now() - session.startedAt : null
    })
    if (session.profileDir && !keepProfile) {
        cleanupProfile(session.profileDir)
        session.profileDir = null
    }
}

const armTimeout = (ms, message) => {
    clearTimers()
    session.timeoutTimer = setTimeout(() => {
        void (async () => {
            await closeLoginBrowser()
            finishSession('timeout', message)
        })()
    }, ms)
}

const loadPuppeteer = () => {
    try {
        return require('puppeteer-core')
    } catch (error) {
        throw new Error(`加载 puppeteer-core 失败: ${error.message}`)
    }
}

const readLocalToken = async page => page.evaluate(() => {
    try { return localStorage.getItem('token') || '' } catch (_) { return '' }
}).catch(() => '')

const readCookieHeader = async page => {
    try {
        const cookies = await page.cookies(getZaiBaseUrl())
        return cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
    } catch (_) {
        return ''
    }
}

const inspectToken = token => {
    const value = String(token || '').trim()
    if (!value || !value.startsWith('eyJ') || value.split('.').length !== 3) return null
    const payload = decodeZaiJwt(value)
    if (!payload?.email || !payload?.userId) return null
    return {
        token: value,
        email: payload.email,
        userId: payload.userId,
        exp: payload.exp || null,
        guest: isGuestIdentity(payload.email, payload.userId)
    }
}

const readUsableCredentials = async () => {
    const page = session.page
    if (!page || page.isClosed()) return { error: '登录浏览器已关闭，请重新发起绑定' }
    const localToken = await readLocalToken(page)
    const candidates = [localToken, session.networkToken].filter(Boolean)
    const parsed = candidates.map(inspectToken).filter(Boolean)
    const usable = parsed.find(item => !item.guest)
    if (usable) {
        return { ...usable, cookie: await readCookieHeader(page) }
    }
    if (parsed.some(item => item.guest) && !session.guestSeen) {
        session.guestSeen = true
        session.message = '检测到游客会话，请在登录窗口切换为真实 z.ai 账号；系统会在登录成功后自动绑定。'
        bindingLog('WARN', '检测到游客身份，等待用户登录真实账号')
    }
    return null
}

const collectCredentials = async (timeoutMs = CREDENTIAL_POLL_TIMEOUT_MS) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (session.state !== 'waiting_login' || !['login', 'confirming'].includes(session.phase)) {
            return { error: '绑定会话已结束，请重新发起绑定' }
        }
        const credentials = await readUsableCredentials()
        if (credentials?.error || credentials) return credentials
        await new Promise(resolve => setTimeout(resolve, 500))
    }

    if (session.guestSeen) {
        return { error: '窗口内仍是游客身份（可能点了「跳过」）。请在窗口内用邮箱密码重新登录后再试' }
    }
    return { error: '未从登录页面读取到有效 z.ai 会话凭据，请确认已进入聊天界面后再试' }
}

const saveCredentials = async extracted => {
    if (session.completing || session.state !== 'waiting_login') return { ok: false, error: '绑定正在结束，请稍候' }
    session.completing = true
    session.phase = 'saving'
    session.message = '已检测到登录账号，正在安全保存凭据…'
    bindingLog('INFO', '从当前页面检测到真实账号会话，准备入池', {
        email: extracted.email.replace(/^(.{3}).*(@.*)$/, '$1***$2'),
        userId: extracted.userId,
        hasCookie: Boolean(extracted.cookie)
    })

    const identity = {
        email: extracted.email,
        userId: extracted.userId,
        cookie: extracted.cookie,
        browserProfileDir: session.profileDir
    }
    const result = pool.addAccount(extracted.token, extracted.email.split('@')[0], identity)
    let ok = result.ok
    if (!ok && result.error?.includes('已存在')) {
        ok = pool.updateAccountToken(extracted.email, extracted.token, identity).ok
    }
    if (!ok) {
        await closeLoginBrowser()
        finishSession('error', `凭据入池失败: ${result.error || '未知错误'}`)
        return { ok: false, error: `凭据入池失败: ${result.error || '未知错误'}` }
    }

    clearTimers()
    await closeLoginBrowser()
    const { rememberSession } = require('./oracle.js')
    rememberSession(session.profileDir, extracted.email)
    bindingLog('SUCCESS', '认证窗口已关闭，聊天将按需启动独立后台浏览器')
    logger.success(`z.ai 账号绑定成功: ${extracted.email}`, 'ZAI')
    finishSession('success', `账号 ${extracted.email} 绑定成功（认证窗口已关闭）`, extracted.email, true)
    return { ok: true, email: extracted.email }
}

const monitorLoginCredentials = async () => {
    while (session.state === 'waiting_login' && session.phase === 'login') {
        const extracted = await readUsableCredentials()
        if (extracted?.error) {
            bindingLog('WARN', extracted.error)
            await closeLoginBrowser()
            finishSession('error', extracted.error)
            return
        }
        if (extracted) {
            await saveCredentials(extracted)
            return
        }
        await new Promise(resolve => setTimeout(resolve, CREDENTIAL_POLL_INTERVAL_MS))
    }
}

/**
 * 阶段一：启动真实浏览器窗口，用户手动登录。
 */
const startZaiBinding = async () => {
    bindingLog('INFO', '收到绑定请求（真实浏览器登录 → 页面凭据提取）', {
        currentState: session.state,
        proxy: '(绑定窗口沿用浏览器默认网络环境)'
    })
    if (session.state === 'waiting_login') {
        bindingLog('WARN', '拒绝重复绑定：已有会话进行中')
        return { ok: false, error: '已有绑定会话进行中，请先完成登录或取消当前会话' }
    }

    const browserPath = detectBrowserPath()
    if (!browserPath) {
        bindingLog('ERROR', '未找到本机 Chrome/Edge，绑定无法启动', { checked: BROWSER_CANDIDATES.filter(Boolean) })
        return { ok: false, error: '未找到本机 Chrome/Edge，请安装后重试，或使用「导入账号」手动粘贴 token' }
    }

    await closeLoginBrowser()
    clearTimers()
    const profileDir = PROFILE_DIR + '-' + randomUUID()
    try { fs.mkdirSync(profileDir, { recursive: true }) } catch (error) {
        bindingLog('ERROR', '创建登录 profile 目录失败', error)
        return { ok: false, error: `创建登录环境失败: ${error.message}` }
    }

    session.startedAt = Date.now()
    session.finishedAt = null
    session.boundEmail = null
    session.profileDir = profileDir
    session.networkToken = ''
    session.guestSeen = false
    session.state = 'waiting_login'
    session.phase = 'login'
    session.message = '正在启动 Chrome，请在弹出窗口中登录 z.ai 并完成验证…'

    try {
        const puppeteer = loadPuppeteer()
        // 登录页依赖阿里云验证码（脚本在 *.aliyuncs.com / *.alicdn.com）。
        // 这些域名被代理掐断时验证框弹不出来，页面会提示
        // "Verification service error, login without verification"。
        // 必须「显式指定代理 + bypass 白名单」同时给，只给 bypass 在系统代理模式下无效。
        const proxyUrl = String(process.env.PROXY_URL || '').trim()
        const proxyArgs = proxyUrl
            ? [
                `--proxy-server=${proxyUrl}`,
                '--proxy-bypass-list=*.aliyuncs.com;*.alicdn.com;*.aliyun.com;*.chatglm.cn;localhost;127.0.0.1;<local>'
            ]
            : []
        session.browser = await puppeteer.launch({
            headless: false,
            executablePath: browserPath,
            userDataDir: profileDir,
            protocolTimeout: 30_000,
            defaultViewport: null,
            ignoreDefaultArgs: ['--enable-automation'],
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-blink-features=AutomationControlled',
                '--no-first-run',
                '--no-default-browser-check',
                '--start-maximized',
                ...proxyArgs
            ]
        })
        const pages = await session.browser.pages()
        session.page = pages[0] || await session.browser.newPage()
        await session.page.setExtraHTTPHeaders({ 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }).catch(() => {})
        session.page.on('request', request => {
            try {
                const authorization = request.headers()?.authorization || ''
                const match = String(authorization).match(/^Bearer\s+(.+)$/i)
                if (match?.[1]) session.networkToken = match[1]
            } catch (_) {}
        })
        session.page.on('pageerror', error => {
            bindingLog('ERROR', '登录页面发生 JavaScript 异常', sanitizeBrowserDiagnostic(error?.message || error))
        })
        session.page.on('console', message => {
            if (message.type() === 'error') {
                bindingLog('WARN', '登录页面控制台错误', sanitizeBrowserDiagnostic(message.text()))
            }
        })
        session.page.on('requestfailed', request => {
            bindingLog('WARN', '登录页面资源请求失败', {
                url: sanitizeBrowserUrl(request.url()),
                error: sanitizeBrowserDiagnostic(request.failure()?.errorText)
            })
        })
        const response = await session.page.goto(getZaiBaseUrl(), { waitUntil: 'domcontentloaded', timeout: 60_000 })
        const pageInfo = await session.page.evaluate(() => ({
            title: document.title,
            readyState: document.readyState,
            viewport: `${window.innerWidth}x${window.innerHeight}`
        })).catch(() => null)
        bindingLog('INFO', '登录页面导航完成', {
            url: sanitizeBrowserUrl(session.page.url()),
            status: response?.status() ?? null,
            ...(pageInfo && typeof pageInfo === 'object' ? pageInfo : {})
        })
    } catch (error) {
        await closeLoginBrowser()
        finishSession('error', `启动登录浏览器失败: ${error.message}`)
        return { ok: false, error: `启动登录浏览器失败: ${error.message}` }
    }

    session.completing = false
    session.message = '浏览器已打开，请登录 z.ai 账号并完成验证；检测到真实账号后会自动完成绑定。'
    armTimeout(LOGIN_PHASE_TIMEOUT_MS, '绑定超时（10 分钟未确认登录），请重试')
    bindingLog('SUCCESS', `真实登录窗口已打开（${browserPath}，profile: ${profileDir}）`)
    void monitorLoginCredentials().catch(async error => {
        bindingLog('ERROR', '自动检测登录凭据失败', error.message)
        if (session.state === 'waiting_login') {
            await closeLoginBrowser()
            finishSession('error', `自动检测登录凭据失败: ${error.message}`)
        }
    })
    return { ok: true }
}

/**
 * 阶段二：读取 localStorage/Authorization/Cookie 入池，保存认证 Profile 并关闭窗口。
 */
const confirmZaiLogin = async () => {
    if (session.state !== 'waiting_login' || !['login', 'confirming'].includes(session.phase)) {
        return { ok: false, error: '当前不在等待登录的阶段，请重新发起绑定' }
    }
    if (!session.browser || !session.page || session.page.isClosed()) {
        return { ok: false, error: '登录浏览器不存在或已关闭，请重新发起绑定' }
    }

    if (session.completing) return { ok: false, error: '绑定正在结束，请稍候' }
    session.phase = 'confirming'
    session.message = '正在从当前登录页面读取 token、Authorization 和 Cookie…'
    armTimeout(CONFIRM_PHASE_TIMEOUT_MS, '绑定超时（提取凭据阶段未完成），请重试')

    const extracted = await collectCredentials()
    if (extracted.error) {
        bindingLog('WARN', `实时凭据提取失败: ${extracted.error}`)
        session.phase = 'login'
        session.message = `${extracted.error}。登录成功后系统会自动检测，也可以重新确认。`
        armTimeout(LOGIN_PHASE_TIMEOUT_MS, '绑定超时，请重试')
        return { ok: false, error: extracted.error }
    }

    return saveCredentials(extracted)
}

const cancelZaiBinding = async () => {
    if (session.state !== 'waiting_login') {
        bindingLog('WARN', `取消绑定请求被拒绝：当前无进行中的会话（state=${session.state}）`)
        return { ok: false, error: '当前没有进行中的绑定会话' }
    }
    bindingLog('INFO', '用户请求取消绑定')
    await closeLoginBrowser()
    finishSession('cancelled', '绑定已取消')
    return { ok: true }
}

const getZaiBindingStatus = () => ({
    state: session.state,
    phase: session.phase,
    message: session.message,
    startedAt: session.startedAt,
    finishedAt: session.finishedAt,
    boundEmail: session.boundEmail
})

module.exports = {
    startZaiBinding,
    confirmZaiLogin,
    cancelZaiBinding,
    getZaiBindingStatus
}

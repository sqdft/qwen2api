const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const pool = require('./pool.js')
const { logger } = require('../../utils/logger')

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
const PROFILE_PARENT = path.join(__dirname, '../../../.tmp')
const KIMI_LOGIN_URL = 'https://www.kimi.com/'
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
const finish = (state, message, keepProfile = false) => {
    clearTimer()
    if (!keepProfile) stopBrowser()
    session.state = state; session.phase = null; session.message = message; session.finishedAt = Date.now()
    if (!keepProfile && session.profileDir) { safeRemove(session.profileDir); session.profileDir = null }
}
const decodeJwtPayload = token => {
    try { const part = String(token).split('.')[1]; return part ? JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) : null } catch (_) { return null }
}
const extractEmail = text => (String(text || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/ig) || []).find(email => !/google|sentry|example/i.test(email)) || ''
const looksLikeToken = value => typeof value === 'string' && value.trim().length >= 12 && !/^https?:/i.test(value)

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
const extractStoredValue = (text, key) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const patterns = [
        new RegExp(`(?:[\\\"']?${escaped}[\\\"']?)[\\s\\0:=]+[\\\"']?([A-Za-z0-9._~+\\-/=_]{12,})`, 'gi'),
        new RegExp(`${escaped}[^A-Za-z0-9._~+\\-/=]{1,24}([A-Za-z0-9._~+\\-/=_]{12,})`, 'gi')
    ]
    const candidates = []
    for (const regex of patterns) { let match; while ((match = regex.exec(text))) if (looksLikeToken(match[1])) candidates.push(match[1]) }
    return candidates.sort((a, b) => b.length - a.length)[0] || ''
}

/** 优先使用 CDP 读取真实 localStorage，LevelDB 仅作为窗口关闭/浏览器不支持 CDP 时的后备。 */
const extractFromBrowser = async () => {
    if (!session.profileDir) return null
    try {
        const portFile = path.join(session.profileDir, 'DevToolsActivePort')
        if (!fs.existsSync(portFile)) return null
        const port = Number(fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0])
        if (!port) return null
        const puppeteer = require('puppeteer-core')
        const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null, protocolTimeout: 5000 })
        const pages = await browser.pages()
        const values = []
        for (const page of pages) {
            try {
                const data = await page.evaluate(() => {
                    const out = {}
                    for (let i = 0; i < localStorage.length; i++) { const key = localStorage.key(i); out[key] = localStorage.getItem(key) }
                    return out
                })
                values.push(JSON.stringify(data))
            } catch (_) {}
        }
        try { await browser.disconnect() } catch (_) {}
        return values.join('\n')
    } catch (_) { return null }
}

const extractCredentials = async profileDir => {
    const browserText = await extractFromBrowser()
    const text = `${browserText || ''}\n${collectProfileText(profileDir)}`
    if (!text.trim()) return { error: '登录窗口还没有产生 Local Storage 数据，请确认已打开 Kimi 页面并完成登录' }
    const refreshToken = extractStoredValue(text, 'refresh_token') || extractStoredValue(text, 'refreshToken')
    const accessToken = extractStoredValue(text, 'access_token') || extractStoredValue(text, 'accessToken')
    if (!refreshToken && !accessToken) return { error: '未找到 Kimi 会话凭据。请确认已在 Kimi 页面完成登录，再重试一次' }
    // 某些版本只写 access_token；允许先入池该 token，真实请求层会按 JWT 处理。
    const raw = refreshToken || accessToken
    const payload = decodeJwtPayload(accessToken || raw) || {}
    const email = payload.email || payload.user_email || extractEmail(text)
    return { refreshToken: raw, accessToken, accessTokenExpires: Number(payload.exp || 0) * 1000 || 0, email, displayName: payload.name || payload.nickname || (email ? email.split('@')[0] : '') }
}

const startKimiBinding = () => {
    if (session.state === 'waiting_login') return { ok: false, error: '已有 Kimi 绑定会话进行中' }
    const browserPath = detectBrowserPath()
    if (!browserPath) return { ok: false, error: '未找到本机 Chrome 或 Edge，无法打开 Kimi 登录窗口' }
    const profileDir = path.join(PROFILE_PARENT, `kimi-binding-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`)
    try { fs.mkdirSync(profileDir, { recursive: true }) } catch (error) { return { ok: false, error: `创建 Kimi 登录 profile 失败: ${error.message}` } }
    const args = [`--user-data-dir=${profileDir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling', '--window-size=1100,800', `--app=${KIMI_LOGIN_URL}`]
    try { session.child = spawn(browserPath, args, { detached: false, stdio: 'ignore' }); session.child.once('error', error => { if (session.state === 'waiting_login') finish('error', `Kimi 登录窗口启动失败: ${error.message}`) }) } catch (error) { safeRemove(profileDir); return { ok: false, error: `Kimi 登录窗口启动失败: ${error.message}` } }
    session.state = 'waiting_login'; session.phase = 'login'; session.message = '已打开独立 Kimi 登录窗口，请手动完成登录后回到面板确认'; session.startedAt = Date.now(); session.finishedAt = null; session.profileDir = profileDir
    clearTimer(); session.timeoutTimer = setTimeout(() => { if (session.state === 'waiting_login') finish('timeout', 'Kimi 绑定超时，请重试') }, LOGIN_TIMEOUT_MS)
    logger.info('Kimi 独立网页登录窗口已启动', 'KIMI')
    return { ok: true, phase: 'login', message: session.message }
}

const confirmKimiLogin = async () => {
    if (session.state !== 'waiting_login' || !session.profileDir) return { ok: false, error: '当前没有进行中的 Kimi 绑定会话' }
    const extracted = await extractCredentials(session.profileDir)
    if (extracted.error) { session.message = extracted.error; return { ok: false, error: extracted.error } }
    const result = pool.addRefreshToken(extracted.refreshToken, { source: 'browser', email: extracted.email, displayName: extracted.displayName, accessToken: extracted.accessToken, accessTokenExpires: extracted.accessTokenExpires })
    if (!result.ok) { finish('error', `Kimi 凭据入池失败: ${result.error}`); return result }
    logger.success(`Kimi 网页账号绑定成功${extracted.email ? `: ${extracted.email}` : ''}`, 'KIMI')
    finish('success', `Kimi 账号绑定成功${extracted.email ? `：${extracted.email}` : ''}`)
    return { ok: true, account: result.account }
}
const cancelKimiBinding = () => { if (session.state !== 'waiting_login') return { ok: false, error: '当前没有进行中的 Kimi 绑定会话' }; finish('cancelled', 'Kimi 绑定已取消'); return { ok: true } }
const getKimiBindingStatus = () => ({ state: session.state, phase: session.phase, message: session.message, startedAt: session.startedAt, finishedAt: session.finishedAt })

module.exports = { startKimiBinding, confirmKimiLogin, cancelKimiBinding, getKimiBindingStatus, extractCredentials }


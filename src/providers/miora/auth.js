const path = require('path')
const puppeteer = require('puppeteer-core')
const { logger } = require('../../utils/logger')
const { detectBrowserPath, saveAuthState } = require('./auth-state.js')
const { close: closeChatBrowser } = require('./browser.js')

/**
 * miora 登录绑定：打开一个可见浏览器窗口让用户登录 miora.design，
 * 后台轮询检测登录状态，一旦登录成功就把 Cookie + localStorage 抓下来落盘。
 *
 * 与 kimi 的绑定流程同构（开窗 → 轮询 → 抓凭证 → 关闭），
 * 区别是凭证形态不同：miora 需要整份 Cookie + localStorage，
 * 因为页面靠 localStorage 里的 authToken/refreshToken 维持登录。
 */

// 等待人工登录的时长。10 分钟偏紧（走开一下或扫码就超时），放宽到 30 分钟。
const LOGIN_TIMEOUT_MS = 30 * 60 * 1000
const POLL_INTERVAL_MS = 2000
// 用首页：未登录时 miora 会重定向到 /login（可据此判断），用户也能直接看到登录入口。
// 若用聊天页，未登录时只会显示「页面加载失败」，用户无从下手。
const LOGIN_URL = 'https://miora.design/'

// 绑定用的持久浏览器 profile。登录态由浏览器自身维护、页面会自动刷新 token 并写回，
// 因此重新绑定时通常无需人工登录就能直接抓到新鲜凭证——这正是参考项目 Miora Bridge
// 用 edge-debug-profile 长期保持登录的原理（见 local_api/binder.py）。
// 注意：该目录属于登录态资产，不可随意删除。
const PROFILE_DIR = path.join(__dirname, '../../../.tmp/miora-binding-profile')

const session = {
    state: 'idle', // idle | waiting_login | success | error | timeout | cancelled
    message: '',
    startedAt: null,
    finishedAt: null,
    browser: null,
    page: null,
    timer: null,        // 轮询计时器
    timeoutTimer: null  // 整体超时计时器
}

const clearTimer = () => {
    if (session.timer) clearTimeout(session.timer)
    if (session.timeoutTimer) clearTimeout(session.timeoutTimer)
    session.timer = null
    session.timeoutTimer = null
}

const closeBrowser = async () => {
    const browser = session.browser
    session.browser = null
    session.page = null
    if (browser) {
        try { await browser.close() } catch (_) {}
    }
}

const finish = async (state, message) => {
    clearTimer()
    session.state = state
    session.message = message
    session.finishedAt = Date.now()
    await closeBrowser()
    // 绑定成功后凭证已更新，丢弃聊天浏览器让下次请求用新凭证重连
    if (state === 'success') {
        try { await closeChatBrowser() } catch (_) {}
    }
}

/**
 * 页面是否真的处于已登录状态。
 *
 * 判据有两条，缺一不可：
 *   1. URL 已离开登录页——未登录时 miora 会重定向到 /login；
 *   2. 页面上确实有 authToken。
 *
 * 只看第 2 条不行：登录失效后 localStorage 里的 authToken 依然保留，
 * 过期凭证会被误判成已登录，绑定流程随之「秒成功」并把失效状态原样写回，
 * 用户根本没机会重新登录。第 1 条正好补上这个漏洞。
 */
const isLoggedIn = page => {
    if (/\/login/i.test(page.url())) return false
    return page.evaluate(() => {
        try { if (window.localStorage.getItem('authToken')) return true } catch (_) {}
        return document.cookie.split(';').some(part => part.trim().startsWith('authToken='))
    }).catch(() => false)
}

/** 抓取当前页面的 Cookie + localStorage + sessionStorage */
const captureState = async page => {
    const origin = await page.evaluate(() => window.location.origin)
    const local = await page.evaluate(() => Object.fromEntries(
        Object.keys(window.localStorage).map(key => [key, window.localStorage.getItem(key)])
    ))
    const sessionStore = await page.evaluate(() => Object.fromEntries(
        Object.keys(window.sessionStorage).map(key => [key, window.sessionStorage.getItem(key)])
    ))
    let cookies = []
    try { cookies = await page.cookies(origin) } catch (_) {}
    return {
        version: 1,
        saved_at: new Date().toISOString(),
        source_url: page.url(),
        cookies,
        local_storage: { [origin]: local },
        session_storage: { [origin]: sessionStore }
    }
}

const poll = async () => {
    if (session.state !== 'waiting_login') return
    try {
        if (!session.browser || !session.browser.connected) {
            await finish('error', '登录窗口已被关闭，绑定未完成')
            return
        }
        const pages = await session.browser.pages()
        const page = pages.find(item => item.url().startsWith('https://miora.design/')) || session.page
        if (page && !page.isClosed() && await isLoggedIn(page)) {
            const captured = await captureState(page)
            if (saveAuthState(captured)) {
                logger.success(`miora 登录绑定成功（${captured.cookies.length} 个 Cookie）`, 'MIORA')
                await finish('success', '绑定完成，登录状态已保存')
                return
            }
            await finish('error', '登录状态写入失败，请检查 data 目录权限')
            return
        }
    } catch (error) {
        logger.warn(`miora 绑定轮询异常: ${error.message}`, 'MIORA')
    }
    session.timer = setTimeout(poll, POLL_INTERVAL_MS)
}

const startMioraBinding = async () => {
    if (session.state === 'waiting_login') {
        return { ok: false, error: '已有 miora 绑定会话进行中' }
    }
    const executablePath = detectBrowserPath()
    if (!executablePath) {
        return { ok: false, error: '未找到本机 Chrome 或 Edge，无法打开 miora 登录窗口' }
    }

    try {
        session.browser = await puppeteer.launch({
            executablePath,
            headless: false,
            // 持久 profile：登录态留存在这里，由浏览器自身维护并自动刷新 token
            userDataDir: PROFILE_DIR,
            defaultViewport: null,
            args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,880']
        })
        const page = await session.browser.newPage()
        page.setDefaultTimeout(60_000)

        // 刻意不预置已有凭证：miora 登录失效后 localStorage 里的 authToken 依然保留，
        // 注入旧快照会让页面先被判定成「已登录」，绑定流程随即「秒成功」并把失效状态
        // 原样写回，用户根本没机会重新登录。绑定本就是「重新登录」，从干净状态开始。
        session.page = page
        await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 })
        // 等页面渲染出明确信号（模型按钮就绪 / 登录失效提示）再开始轮询：
        // 否则可能在提示条出现前，就把残留的过期 authToken 误判成「已登录」。
        await page.waitForFunction(() => {
            if (location.pathname.startsWith('/login')) return true
            try { if (window.localStorage.getItem('authToken')) return true } catch (_) {}
            return document.cookie.split(';').some(part => part.trim().startsWith('authToken='))
        }, { timeout: 20_000, polling: 500 }).catch(() => {})
    } catch (error) {
        await closeBrowser()
        session.state = 'error'
        session.message = `登录窗口启动失败：${error.message}`
        session.finishedAt = Date.now()
        return { ok: false, error: session.message }
    }

    session.state = 'waiting_login'
    session.message = '已打开 miora 登录窗口，请在其中完成登录；系统会自动识别并保存'
    session.startedAt = Date.now()
    session.finishedAt = null
    clearTimer()
    session.timeoutTimer = setTimeout(() => {
        if (session.state === 'waiting_login') finish('timeout', 'miora 绑定超时，请重试')
    }, LOGIN_TIMEOUT_MS)
    session.timer = setTimeout(poll, POLL_INTERVAL_MS)

    logger.info('miora 登录窗口已启动，等待用户登录', 'MIORA')
    return { ok: true, ...getMioraBindingStatus() }
}

const cancelMioraBinding = async () => {
    if (session.state !== 'waiting_login') {
        return { ok: false, error: '当前没有进行中的 miora 绑定会话' }
    }
    await finish('cancelled', 'miora 绑定已取消')
    return { ok: true }
}

const getMioraBindingStatus = () => ({
    state: session.state,
    message: session.message,
    startedAt: session.startedAt,
    finishedAt: session.finishedAt
})

module.exports = { startMioraBinding, cancelMioraBinding, getMioraBindingStatus }
